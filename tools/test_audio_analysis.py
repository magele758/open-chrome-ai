import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import wave

from audio_analysis import (
    align_speaker_labels, analyze, partition, _analysis_max_threads, _cap_native_threads,
    _configure_torch_threads, _read_part, _select_device, _write_json_atomic,
)

HAS_AUDIO_DEPS = all(importlib.util.find_spec(pkg) is not None for pkg in ('numpy', 'torch'))
needs_audio_deps = unittest.skipUnless(HAS_AUDIO_DEPS, 'requires numpy and torch')

class TimelineTest(unittest.TestCase):
    def test_speakers_overlap_and_gaps(self):
        spans=partition([{'start':2,'end':5,'speaker':'A'}, {'start':4,'end':7,'speaker':'B'}],10)
        self.assertEqual([(s['start'],s['end']) for s in spans],[(0,2),(2,4),(4,5),(5,7),(7,10)])
        self.assertEqual(spans[1]['speaker'],'A')
        self.assertTrue(spans[2]['overlap'])
        self.assertIsNone(spans[2]['speaker'])
        self.assertEqual(spans[2]['speakers'],['A','B'])
        self.assertEqual(spans[3]['speaker'],'B')
    def test_no_speech_preserves_duration(self):
        self.assertEqual(partition([],12)[0]['end'],12)
        self.assertEqual(partition([],12)[0]['kind'],'unknown')
    def test_same_speaker_is_stable(self):
        self.assertEqual(len(partition([{'start':0,'end':4,'speaker':'A'}, {'start':4,'end':10,'speaker':'A'}],10)),1)

def turn(start, end, speaker):
    return {'start': start, 'end': end, 'speaker': speaker}


class SpeakerAlignmentTest(unittest.TestCase):
    def test_swapped_speakers_keep_opening_ids_and_late_speaker_keeps_its_id(self):
        base = [turn(0, 2, 'SPEAKER_00'), turn(2, 4, 'SPEAKER_01')]
        target = [turn(0, 2, 'SPEAKER_01'), turn(2, 12, 'SPEAKER_00'), turn(12, 16, 'SPEAKER_02')]
        original_base = [item.copy() for item in base]
        original_target = [item.copy() for item in target]

        aligned = align_speaker_labels(base, target, window_end=4)

        self.assertEqual(aligned, [turn(0, 2, 'SPEAKER_00'), turn(2, 12, 'SPEAKER_01'), turn(12, 16, 'SPEAKER_02')])
        self.assertEqual(base, original_base)
        self.assertEqual(target, original_target)
        self.assertTrue(all(result is not source for result, source in zip(aligned, target)))

    def test_window_excludes_outside_overlap_and_reserves_existing_ids(self):
        base = [turn(-5, 0, 'SPEAKER_04'), turn(0, 3, 'SPEAKER_00'), turn(10, 20, 'SPEAKER_01')]
        target = [turn(-5, 0, 'SPEAKER_05'), turn(0, 3, 'SPEAKER_01'), turn(10, 20, 'SPEAKER_00'), turn(30, 32, 'SPEAKER_02')]
        self.assertEqual([s['speaker'] for s in align_speaker_labels(base, target, window_end=3)],
                         ['SPEAKER_05', 'SPEAKER_00', 'SPEAKER_03', 'SPEAKER_02'])

    def test_no_overlap_does_not_reuse_any_base_id(self):
        base = [turn(0, 1, 'SPEAKER_00'), turn(1, 2, 'SPEAKER_01')]
        target = [turn(2, 3, 'SPEAKER_00'), turn(3, 4, 'SPEAKER_02'), turn(5, 6, 'SPEAKER_00')]
        self.assertEqual([s['speaker'] for s in align_speaker_labels(base, target)],
                         ['SPEAKER_03', 'SPEAKER_02', 'SPEAKER_03'])


class DeviceSelectionTest(unittest.TestCase):
    def test_explicit_device_then_cuda_mps_cpu(self):
        cuda = Mock(return_value=True)
        mps = Mock(return_value=True)
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=cuda),
                                backends=SimpleNamespace(mps=SimpleNamespace(is_available=mps)))
        with patch.dict(os.environ, PAGELENS_AUDIO_DEVICE=' MPS '):
            self.assertEqual(_select_device(torch), 'mps')
        cuda.assert_not_called()
        mps.assert_not_called()

        with patch.dict(os.environ, PAGELENS_AUDIO_DEVICE=''):
            self.assertEqual(_select_device(torch), 'cuda')
            cuda.return_value = False
            self.assertEqual(_select_device(torch), 'mps')
            del torch.backends.mps
            self.assertEqual(_select_device(torch), 'cpu')


class AnalysisTest(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(temporary)
        self.progress = self.root / 'analysis.json'
        self.enterContext(patch('audio_analysis.Path.home', return_value=self.root))
        self.enterContext(patch.dict(os.environ, PAGELENS_AUDIO_DEVICE='cpu', PAGELENS_PARTIAL_SECONDS='240'))
        with wave.open(str(self.root / 'part-00000.wav'), 'wb') as wav:
            wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            wav.writeframes(b'\x00\x01' * (9 * 16000) + b'\x00\x00' * 16000)
        self.opening = [turn(0, 1, 'SPEAKER_00'), turn(1, 2.01, 'SPEAKER_01')]
        self.full = [turn(0, 1, 'SPEAKER_01'), turn(1, 3, 'SPEAKER_00'), turn(4, 9, 'SPEAKER_02')]

    def fake_diarizer(self, request):
        self.assertEqual(request['sample_rate'], 16000)
        turns = self.opening if request['waveform'].shape == (1, 32000) else self.full
        return SimpleNamespace(speaker_diarization=SimpleNamespace(itertracks=lambda **_: (
            (SimpleNamespace(start=t['start'], end=t['end']), None, t['speaker']) for t in turns
        )))

    def assert_coverage(self, payload):
        self.assertEqual(payload['duration'], 10)
        self.assertEqual(payload['version'], 2)
        self.assertEqual(payload['spans'][0]['start'], 0)
        self.assertEqual(payload['spans'][-1]['end'], 10)
        for first, second in zip(payload['spans'], payload['spans'][1:]):
            self.assertEqual(first['end'], second['start'])

    @needs_audio_deps
    def test_progress_emits_three_contiguous_revisions_with_aligned_speakers(self):
        def classify(item, *, top_k):
            self.assertIsNone(top_k)
            self.assertIsInstance(item, dict)
            self.assertEqual(item['sampling_rate'], 16000)
            self.assertEqual(json.loads(self.progress.read_text())['stage'], 'diarized')
            return [{'label': 'music', 'score': 0}]

        classifier = Mock(side_effect=classify)
        diarizer = Mock(side_effect=self.fake_diarizer)
        with patch('audio_analysis._write_json_atomic', wraps=_write_json_atomic) as write:
            final = analyze(self.root, Mock(return_value=classifier), Mock(return_value=diarizer),
                            progress_path=self.progress, partial_seconds=2)

        stages = [call.args[1] for call in write.call_args_list if call.args[0] == self.progress]
        self.assertEqual([(s['stage'], s['revision'], s['complete']) for s in stages],
                         [('partial', 1, False), ('diarized', 2, False), ('complete', 3, True)])
        for stage in stages:
            self.assert_coverage(stage)
            self.assertEqual(stage['fingerprint'], final['fingerprint'])
            self.assertFalse(stage['background'])
            self.assertEqual([s['speaker'] for s in stage['spans'][:2]], ['SPEAKER_00', 'SPEAKER_01'])
        self.assertEqual(stages[0]['spans'][-1], {
            'start': 2, 'end': 10, 'speaker': None, 'speakers': [], 'overlap': False, 'kind': 'unknown',
        })
        self.assertEqual(stages[1]['spans'][3]['speaker'], 'SPEAKER_02')
        self.assertEqual(stages[2]['spans'][-1]['kind'], 'silence')
        self.assertEqual(classifier.call_count, 4)
        self.assertEqual(diarizer.call_count, 2)
        self.assertEqual(json.loads(self.progress.read_text()), final)
        self.assertEqual(stages[-1], final)

    @needs_audio_deps
    def test_positional_factories_no_progress_and_cache_hit_replays_final(self):
        classifier = Mock(return_value=[])
        diarizer_factory = Mock(return_value=self.fake_diarizer)
        with patch.dict(sys.modules, soundfile=None):
            final = analyze(self.root, Mock(return_value=classifier), diarizer_factory, partial_seconds=2)
            self.assertEqual(final['stage'], 'complete')
            self.assertEqual(final['spans'][0]['speaker'], 'SPEAKER_01')
            self.assertFalse(self.progress.exists())
            self.assert_coverage(final)

            unused_factory = Mock(side_effect=AssertionError('cache should skip both model factories'))
            cached = analyze(self.root, unused_factory, unused_factory, self.progress, 2)
            self.assertEqual(cached, final)
            self.assertEqual(json.loads(self.progress.read_text()), final)
            unused_factory.assert_not_called()

    @needs_audio_deps
    def test_accelerated_diarization_move_or_inference_falls_back_once(self):
        for failure in ('move', 'inference'):
            with self.subTest(failure=failure), patch.dict(os.environ, PAGELENS_AUDIO_DEVICE='mps',
                                                         PAGELENS_DIARIZATION_MODEL=f'test-{failure}'):
                attempts = []
                device = None

                def move(target):
                    nonlocal device
                    device = target.type
                    if device == 'mps' and failure == 'move':
                        raise RuntimeError('move failed')

                def infer(request):
                    attempts.append((device, request['waveform'].shape[-1]))
                    if device == 'mps':
                        raise RuntimeError('inference failed')
                    return self.fake_diarizer(request)

                diarizer = Mock(side_effect=infer)
                diarizer.to = Mock(side_effect=move)
                final = analyze(self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=diarizer),
                                self.progress, 2)

                self.assertEqual([call.args[0].type for call in diarizer.to.call_args_list], ['mps', 'cpu'])
                expected_attempts = [('mps', 32000)] if failure == 'inference' else []
                self.assertEqual(attempts, expected_attempts + [('cpu', 32000), ('cpu', 160000)])
                self.assertEqual(final['spans'][0]['speaker'], 'SPEAKER_00')

    @needs_audio_deps
    def test_default_ast_batches_and_can_retry_item_by_item_on_cpu(self):
        for failure in (None, 'move', 'inference'):
            with self.subTest(failure=failure), patch.dict(os.environ, PAGELENS_AUDIO_DEVICE='cuda',
                                                         PAGELENS_DIARIZATION_MODEL=f'ast-{failure}'):
                def batch(inputs, *, top_k, batch_size):
                    self.assertIsNone(top_k)
                    self.assertEqual(batch_size, 8)
                    self.assertEqual(len(inputs), 4)
                    if failure == 'inference':
                        raise RuntimeError('GPU batch failed')
                    return [[] for _ in inputs]

                def load(_, *, model, device):
                    if device == -1:
                        return cpu_classifier
                    if failure == 'move':
                        raise RuntimeError('GPU init failed')
                    return gpu_classifier

                gpu_classifier = Mock(side_effect=batch)
                cpu_classifier = Mock(return_value=[])
                pipeline = Mock(side_effect=load)
                with patch.dict(sys.modules, transformers=SimpleNamespace(pipeline=pipeline)):
                    final = analyze(self.root, diarizer_factory=Mock(return_value=self.fake_diarizer))

                self.assertEqual([call.kwargs['device'] for call in pipeline.call_args_list],
                                 ['cuda', -1] if failure else ['cuda'])
                self.assertEqual(gpu_classifier.call_count, 0 if failure == 'move' else 1)
                self.assertEqual(cpu_classifier.call_count, 4 if failure else 0)
                self.assertTrue(all(isinstance(call.args[0], dict) for call in cpu_classifier.call_args_list))
                self.assertEqual(final['stage'], 'complete')

    @needs_audio_deps
    def test_demucs_falls_back_on_accelerator_error_and_caches_background(self):
        import torch

        def get_stems(model, mix, *, device, **kwargs):
            if device == 'mps':
                raise RuntimeError('complex STFT is unavailable')
            return torch.stack([mix, mix], dim=1)

        model = Mock(sources=['vocals', 'other'])
        model.eval.return_value = model
        apply_model = Mock(side_effect=get_stems)
        modules = {'demucs.pretrained': SimpleNamespace(get_model=Mock(return_value=model)),
                   'demucs.apply': SimpleNamespace(apply_model=apply_model)}
        classifier = Mock(return_value=[{'label': 'music', 'score': .7}])
        with patch.dict(os.environ, PAGELENS_AUDIO_DEVICE='mps'), patch.dict(sys.modules, modules):
            final = analyze(self.root, Mock(return_value=classifier), Mock(return_value=self.fake_diarizer),
                            self.progress)

        self.assertEqual([call.kwargs['device'] for call in apply_model.call_args_list], ['mps', 'cpu', 'cpu', 'cpu'])
        model.cpu.assert_called_once()
        self.assertTrue(final['background'])
        self.assertEqual([s['kind'] for s in final['spans']], ['speech', 'speech', 'music', 'speech', 'silence'])
        background = self.root / 'background-00000.wav'
        data = background.read_bytes()
        background.unlink()
        self.assertEqual(analyze(self.root), final)
        self.assertEqual(background.read_bytes(), data)

    def test_thread_cap_falls_back_and_ignores_late_interop(self):
        torch = Mock()
        torch.set_num_interop_threads.side_effect = RuntimeError('already started')
        cpu = os.cpu_count() or 1
        with patch.dict(os.environ, {'PAGELENS_ANALYSIS_THREADS': 'nope'}):
            self.assertEqual(_analysis_max_threads(), max(1, min(2, cpu)))
            _configure_torch_threads(torch)
        torch.set_num_threads.assert_called_once_with(max(1, min(2, cpu)))
        torch.set_num_interop_threads.assert_called_once_with(1)
        with patch.dict(os.environ, {'PAGELENS_ANALYSIS_THREADS': '99'}):
            self.assertEqual(_analysis_max_threads(), cpu)
        with patch.dict(os.environ, {'PAGELENS_ANALYSIS_THREADS': '0'}):
            self.assertEqual(_analysis_max_threads(), 1)
        with patch.dict(os.environ, {'PAGELENS_ANALYSIS_THREADS': ''}):
            self.assertEqual(_analysis_max_threads(), max(1, min(2, cpu)))

    @needs_audio_deps
    def test_cold_analyze_configures_torch_threads(self):
        import torch
        with patch('audio_analysis._configure_torch_threads', wraps=_configure_torch_threads) as configure:
            analyze(self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=self.fake_diarizer), partial_seconds=2)
        configure.assert_called_once()
        self.assertIs(configure.call_args.args[0], torch)

    @needs_audio_deps
    def test_warm_sidecar_skips_pcm_read_and_mismatch_rehashes(self):
        keys = (
            'OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS',
            'NUMEXPR_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS',
        )
        saved = {key: os.environ.pop(key, None) for key in keys}
        saved_cap = os.environ.get('PAGELENS_ANALYSIS_THREADS')
        os.environ['PAGELENS_ANALYSIS_THREADS'] = '2'
        try:
            final = analyze(self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=self.fake_diarizer), partial_seconds=2)
            for key in keys:
                self.assertEqual(os.environ[key], '2')
            _cap_native_threads()
            os.environ['OMP_NUM_THREADS'] = '8'
            _cap_native_threads()
            self.assertEqual(os.environ['OMP_NUM_THREADS'], '8')

            with patch('audio_analysis._read_part', side_effect=AssertionError('pcm read')):
                cached = analyze(self.root, Mock(side_effect=AssertionError('classifier')), Mock(side_effect=AssertionError('diarizer')), self.progress, 2)
            self.assertEqual(cached, final)
            self.assertEqual(json.loads(self.progress.read_text()), final)

            # Hardlinked parts in a fresh job directory (as media_helper.apply_extract_cache does) must also hit warm cache.
            with tempfile.TemporaryDirectory() as linked_tmp:
                linked_root = Path(linked_tmp)
                os.link(self.root / 'part-00000.wav', linked_root / 'part-00000.wav')
                with patch('audio_analysis._read_part', side_effect=AssertionError('pcm read across job dirs')):
                    linked_cached = analyze(linked_root, Mock(side_effect=AssertionError('classifier')), Mock(side_effect=AssertionError('diarizer')), partial_seconds=2)
                self.assertEqual(linked_cached, final)

            wav = self.root / 'part-00000.wav'
            st = wav.stat()
            os.utime(wav, ns=(st.st_atime_ns, st.st_mtime_ns + 1000))
            reads = []

            def wrapped(path, np, sf):
                reads.append(Path(path))
                return _read_part(path, np, sf)

            with patch('audio_analysis._read_part', side_effect=wrapped):
                again = analyze(self.root, Mock(side_effect=AssertionError('classifier')), Mock(side_effect=AssertionError('diarizer')), partial_seconds=2)
            self.assertEqual([path.name for path in reads], ['part-00000.wav'])
            self.assertEqual(again['fingerprint'], final['fingerprint'])
            self.assertEqual(again, final)
        finally:
            if saved_cap is None:
                os.environ.pop('PAGELENS_ANALYSIS_THREADS', None)
            else:
                os.environ['PAGELENS_ANALYSIS_THREADS'] = saved_cap
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

    def test_sanitize_tls_env_removes_missing_bundle_only(self):
        from audio_analysis import _sanitize_tls_env
        real_file = self.root / 'ca.pem'
        real_file.write_text('ok', encoding='utf-8')
        missing = str(self.root / 'missing-proxy-cert.pem')
        with patch.dict(os.environ, REQUESTS_CA_BUNDLE=missing, SSL_CERT_FILE=str(real_file), clear=False):
            _sanitize_tls_env()
            self.assertNotIn('REQUESTS_CA_BUNDLE', os.environ)
            self.assertEqual(os.environ.get('SSL_CERT_FILE'), str(real_file))


if __name__ == '__main__':
    unittest.main()
