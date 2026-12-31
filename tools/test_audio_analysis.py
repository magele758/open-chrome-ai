import array
import contextlib
import importlib.util
import json
import math
import os
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))

from audio_analysis import (
    align_speaker_labels, analyze, partition, _analysis_max_threads, _cap_mps_watermarks,
    _cap_native_threads, _classify, _classify_chunk_size, _configure_diarizer_batches,
    _configure_torch_threads, _demucs_policy, _demucs_policy_tag, _gpu_yield_seconds,
    _lower_process_priority, _read_part, _release_accelerator_memory, _select_demucs_spans,
    _select_device, _write_json_atomic, _yield_gpu,
)

HAS_AUDIO_DEPS = all(importlib.util.find_spec(pkg) is not None for pkg in ('numpy', 'torch'))
needs_audio_deps = unittest.skipUnless(HAS_AUDIO_DEPS, 'requires numpy and torch')


@contextlib.contextmanager
def clean_env(remove=(), **values):
    with patch.dict(os.environ, {}, clear=False):
        for key in remove:
            os.environ.pop(key, None)
        for key, value in values.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        yield


@contextlib.contextmanager
def patch_modules(overrides):
    sentinel = object()
    saved = {name: sys.modules.get(name, sentinel) for name in overrides}
    sys.modules.update(overrides)
    try:
        yield
    finally:
        for name, previous in saved.items():
            if previous is sentinel:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous


class _FakeAudioArray:
    """Minimal 1-D stand-in for the numpy ops used by analyze() on CPU."""

    def __init__(self, data, kind='float32'):
        self._data = list(data)
        self._kind = kind

    def astype(self, dtype):
        if dtype != 'float32':
            raise ValueError(f'unsupported dtype {dtype!r}')
        return _FakeAudioArray((float(value) for value in self._data), kind='float32')

    def tobytes(self):
        if self._kind == 'int16':
            packed = array.array('h', (int(value) for value in self._data))
            if sys.byteorder != 'little':
                packed.byteswap()
            return packed.tobytes()
        return b''.join(struct.pack('<f', float(value)) for value in self._data)

    def __len__(self):
        return len(self._data)

    def __getitem__(self, key):
        if isinstance(key, slice):
            return _FakeAudioArray(self._data[key], kind=self._kind)
        return self._data[key]

    def __iter__(self):
        return iter(self._data)

    def __truediv__(self, scalar):
        return _FakeAudioArray((value / scalar for value in self._data), kind='float32')

    def __mul__(self, other):
        if isinstance(other, _FakeAudioArray):
            return _FakeAudioArray(
                (left * right for left, right in zip(self._data, other._data)),
                kind=self._kind,
            )
        return _FakeAudioArray((value * other for value in self._data), kind=self._kind)


def _stdlib_numpy():
    def frombuffer(buffer, dtype='<i2'):
        if dtype not in ('<i2', 'int16'):
            raise ValueError(f'unsupported dtype {dtype!r}')
        samples = array.array('h')
        samples.frombytes(buffer)
        if sys.byteorder != 'little':
            samples.byteswap()
        return _FakeAudioArray(samples, kind='int16')

    def concatenate(chunks):
        data = []
        kind = 'float32'
        for chunk in chunks:
            data.extend(chunk)
            kind = getattr(chunk, '_kind', kind)
        return _FakeAudioArray(data, kind=kind)

    def mean(values):
        data = list(values)
        return sum(data) / len(data) if data else 0.0

    def sqrt(value):
        if isinstance(value, _FakeAudioArray):
            return _FakeAudioArray((math.sqrt(item) for item in value), kind=value._kind)
        return math.sqrt(value)

    def maximum(values):
        return max(values)

    def absolute(values):
        if isinstance(values, _FakeAudioArray):
            return _FakeAudioArray((abs(item) for item in values), kind=values._kind)
        return abs(values)

    return SimpleNamespace(
        frombuffer=frombuffer,
        concatenate=concatenate,
        mean=mean,
        sqrt=sqrt,
        max=maximum,
        abs=absolute,
    )


def _stdlib_torch():
    def from_numpy(audio):
        length = len(audio)
        tensor = SimpleNamespace(shape=(length,))

        def unsqueeze(dim):
            if dim != 0:
                raise ValueError(f'unsupported unsqueeze dim {dim}')
            return SimpleNamespace(shape=(1, length))

        tensor.unsqueeze = unsqueeze
        return tensor

    return SimpleNamespace(
        from_numpy=from_numpy,
        set_num_threads=lambda *_args, **_kwargs: None,
        set_num_interop_threads=lambda *_args, **_kwargs: None,
    )


@contextlib.contextmanager
def audio_runtime():
    """Use real numpy/torch when present; otherwise stub the analyze() import surface."""
    if HAS_AUDIO_DEPS:
        yield
        return
    with patch_modules({
        'numpy': _stdlib_numpy(),
        'torch': _stdlib_torch(),
        'soundfile': None,
    }):
        yield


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

    def test_sixty_second_window_keeps_two_speakers_when_full_run_swaps_and_adds_third(self):
        base = [turn(0, 25, 'SPEAKER_00'), turn(25, 60, 'SPEAKER_01')]
        target = [turn(0, 25, 'SPEAKER_01'), turn(25, 70, 'SPEAKER_00'), turn(70, 90, 'SPEAKER_02')]
        original_base = [item.copy() for item in base]
        original_target = [item.copy() for item in target]

        aligned = align_speaker_labels(base, target, window_end=60)

        self.assertEqual(aligned, [
            turn(0, 25, 'SPEAKER_00'), turn(25, 70, 'SPEAKER_01'), turn(70, 90, 'SPEAKER_02'),
        ])
        self.assertEqual(base, original_base)
        self.assertEqual(target, original_target)
        self.assertEqual({item['speaker'] for item in aligned}, {'SPEAKER_00', 'SPEAKER_01', 'SPEAKER_02'})

    def test_sixty_second_window_gives_late_third_speaker_a_non_conflicting_id(self):
        base = [turn(0, 30, 'SPEAKER_00'), turn(30, 60, 'SPEAKER_01')]
        target = [turn(0, 30, 'SPEAKER_02'), turn(30, 50, 'SPEAKER_00'), turn(70, 90, 'SPEAKER_01')]
        aligned = align_speaker_labels(base, target, window_end=60)
        self.assertEqual([item['speaker'] for item in aligned], ['SPEAKER_00', 'SPEAKER_01', 'SPEAKER_03'])
        self.assertNotIn(aligned[2]['speaker'], {'SPEAKER_00', 'SPEAKER_01'})


def write_mono_wav(path, seconds, sample=b'\x00\x01'):
    frames = int(round(seconds * 16000))
    with wave.open(str(path), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(sample * frames)


class DefaultPartialWindowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if HAS_AUDIO_DEPS:
            for module_name in ('numpy', 'torch'):
                try:
                    __import__(module_name)
                except ImportError:
                    pass

    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(temporary)
        self.progress = self.root / 'analysis.json'
        self.enterContext(patch('audio_analysis.Path.home', return_value=self.root))
        self.enterContext(audio_runtime())

    def fake_diarizer(self, opening, full, opening_samples):
        def infer(request):
            self.assertEqual(request['sample_rate'], 16000)
            turns = opening if request['waveform'].shape[-1] == opening_samples else full
            return SimpleNamespace(speaker_diarization=SimpleNamespace(itertracks=lambda **_: (
                (SimpleNamespace(start=t['start'], end=t['end']), None, t['speaker']) for t in turns
            )))
        return infer

    def test_default_sixty_second_window_emits_partial_on_ninety_second_multispeaker_audio(self):
        write_mono_wav(self.root / 'part-00000.wav', 90)
        opening = [turn(0, 25, 'SPEAKER_00'), turn(25, 60, 'SPEAKER_01')]
        full = [turn(0, 25, 'SPEAKER_01'), turn(25, 70, 'SPEAKER_00'), turn(70, 90, 'SPEAKER_02')]
        seen = []

        def infer(request):
            seen.append(int(request['waveform'].shape[-1]))
            return self.fake_diarizer(opening, full, 60 * 16000)(request)

        with (
            clean_env(('PAGELENS_PARTIAL_SECONDS',), PAGELENS_AUDIO_DEVICE='cpu'),
            patch('audio_analysis._write_json_atomic', wraps=_write_json_atomic) as write,
        ):
            final = analyze(
                self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=infer),
                progress_path=self.progress,
            )

        self.assertEqual(seen, [60 * 16000, 90 * 16000])
        stages = [call.args[1] for call in write.call_args_list if call.args[0] == self.progress]
        self.assertEqual([(s['stage'], s['revision'], s['complete']) for s in stages],
                         [('partial', 1, False), ('diarized', 2, False), ('complete', 3, True)])
        partial = stages[0]
        self.assertEqual(partial['duration'], 90)
        self.assertEqual([s['speaker'] for s in partial['spans'] if s['kind'] == 'speech'],
                         ['SPEAKER_00', 'SPEAKER_01'])
        self.assertEqual(partial['spans'][-1], {
            'start': 60, 'end': 90, 'speaker': None, 'speakers': [], 'overlap': False, 'kind': 'unknown',
        })
        collapsed = []
        for span in final['spans']:
            if span['kind'] == 'speech' and (not collapsed or collapsed[-1] != span['speaker']):
                collapsed.append(span['speaker'])
        self.assertEqual(collapsed, ['SPEAKER_00', 'SPEAKER_01', 'SPEAKER_02'])
        self.assertEqual(stages[-1], final)

    def test_partial_window_env_and_argument_still_override_default(self):
        write_mono_wav(self.root / 'part-00000.wav', 90)
        opening_two = [turn(0, 1, 'SPEAKER_00'), turn(1, 2, 'SPEAKER_01')]
        full = [turn(0, 1, 'SPEAKER_01'), turn(1, 3, 'SPEAKER_00'), turn(4, 9, 'SPEAKER_02')]
        seen = []

        def infer(request):
            seen.append(int(request['waveform'].shape[-1]))
            turns = opening_two if request['waveform'].shape[-1] == 2 * 16000 else full
            return SimpleNamespace(speaker_diarization=SimpleNamespace(itertracks=lambda **_: (
                (SimpleNamespace(start=t['start'], end=t['end']), None, t['speaker']) for t in turns
            )))

        with clean_env(PAGELENS_AUDIO_DEVICE='cpu', PAGELENS_PARTIAL_SECONDS='240',
                       PAGELENS_DIARIZATION_MODEL='partial-env-240'):
            analyze(self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=infer),
                    progress_path=self.progress)
        self.assertEqual(seen, [90 * 16000])

        seen.clear()
        with clean_env(('PAGELENS_PARTIAL_SECONDS',), PAGELENS_AUDIO_DEVICE='cpu',
                       PAGELENS_DIARIZATION_MODEL='partial-arg-2'):
            analyze(self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=infer),
                    progress_path=self.progress, partial_seconds=2)
        self.assertEqual(seen[0], 2 * 16000)
        self.assertEqual(seen[-1], 90 * 16000)

    def test_duration_at_or_below_seventy_five_seconds_skips_default_partial(self):
        write_mono_wav(self.root / 'part-00000.wav', 75)
        seen = []
        full = [turn(0, 20, 'SPEAKER_00'), turn(20, 75, 'SPEAKER_01')]

        def infer(request):
            seen.append(int(request['waveform'].shape[-1]))
            return SimpleNamespace(speaker_diarization=SimpleNamespace(itertracks=lambda **_: (
                (SimpleNamespace(start=t['start'], end=t['end']), None, t['speaker']) for t in full
            )))

        with clean_env(('PAGELENS_PARTIAL_SECONDS',), PAGELENS_AUDIO_DEVICE='cpu'):
            analyze(self.root, Mock(return_value=Mock(return_value=[])), Mock(return_value=infer),
                    progress_path=self.progress)
        self.assertEqual(seen, [75 * 16000])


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
    @classmethod
    def setUpClass(cls):
        if HAS_AUDIO_DEPS:
            # Pre-import C-extension packages once so patch.dict(sys.modules, ...) in individual
            # tests cannot evict them and trigger single-init ImportError on subsequent tests.
            for module_name in ('numpy', 'torch', 'scipy.signal'):
                try:
                    __import__(module_name)
                except ImportError:
                    pass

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

    @needs_audio_deps
    def test_stage_by_stage_memory_release_on_mps(self):
        import torch

        events = []
        observed_batches = []

        def move(target):
            events.append(('diarizer.to', target.type))

        def infer(request):
            observed_batches.append((diarizer.segmentation_batch_size, diarizer.embedding_batch_size))
            events.append('diarize')
            return self.fake_diarizer(request)

        def batch_classify(batch, *, top_k, batch_size):
            self.assertIsNone(top_k)
            self.assertEqual(batch_size, 8)
            events.append(('classify', len(batch)))
            return [[{'label': 'music', 'score': 0.7}] for _ in batch]

        def get_stems(model, mix, *, device, **kwargs):
            events.append(('demucs', device))
            return torch.stack([mix, mix], dim=1)

        def record_release(torch_mod, device):
            self.assertIs(torch_mod, torch)
            events.append(('release', device))
            return _release_accelerator_memory(torch_mod, device)

        diarizer = Mock(side_effect=infer)
        diarizer.to = Mock(side_effect=move)
        diarizer.segmentation_batch_size = 32
        diarizer.embedding_batch_size = 32

        gpu_classifier = Mock(side_effect=batch_classify)
        pipeline = Mock(return_value=gpu_classifier)

        model = Mock(sources=['vocals', 'other'])
        model.eval.return_value = model
        apply_model = Mock(side_effect=get_stems)
        modules = {
            'transformers': SimpleNamespace(pipeline=pipeline),
            'demucs.pretrained': SimpleNamespace(get_model=Mock(return_value=model)),
            'demucs.apply': SimpleNamespace(apply_model=apply_model),
        }
        env_remove = (
            'PYTORCH_MPS_HIGH_WATERMARK_RATIO', 'PYTORCH_MPS_LOW_WATERMARK_RATIO',
            'PAGELENS_DIARIZATION_BATCH_SIZE', 'PAGELENS_DEMUCS_MIN_SCORE',
            'PAGELENS_DEMUCS_MIN_SPAN_SECONDS', 'PAGELENS_DEMUCS_MIN_SECONDS',
        )
        with (
            clean_env(
                env_remove,
                PAGELENS_AUDIO_DEVICE='mps',
                PAGELENS_ENABLE_DEMUCS='auto',
                PAGELENS_CLASSIFY_CHUNK_SIZE='2',
                PAGELENS_GPU_YIELD_MS='15',
            ),
            patch_modules(modules),
            patch('audio_analysis._release_accelerator_memory', side_effect=record_release),
            patch('audio_analysis.time.sleep', side_effect=lambda sec: events.append(('sleep', sec))),
        ):
            final = analyze(self.root, diarizer_factory=Mock(return_value=diarizer), progress_path=self.progress)

        self.assertTrue(final['background'])
        self.assertEqual(observed_batches, [(8, 8)])
        diarize_idx = events.index('diarize')
        classify_indices = [i for i, ev in enumerate(events) if isinstance(ev, tuple) and ev[0] == 'classify']
        demucs_indices = [i for i, ev in enumerate(events) if ev == ('demucs', 'mps')]
        self.assertEqual(len(classify_indices), 2)
        self.assertEqual(len(demucs_indices), 3)

        # Release occurs between diarization and classification.
        self.assertIn(('release', 'mps'), events[diarize_idx + 1:classify_indices[0]])
        # Chunked classify releases and yields between chunks.
        between_chunks = events[classify_indices[0] + 1:classify_indices[1]]
        self.assertIn(('release', 'mps'), between_chunks)
        self.assertIn(('sleep', 0.015), between_chunks)
        # Release occurs between classification and Demucs.
        self.assertIn(('release', 'mps'), events[classify_indices[-1] + 1:demucs_indices[0]])
        # Demucs releases and yields between spans, and releases after the final span.
        for prev_idx, next_idx in zip(demucs_indices, demucs_indices[1:]):
            between_spans = events[prev_idx + 1:next_idx]
            self.assertIn(('release', 'mps'), between_spans)
            self.assertIn(('sleep', 0.015), between_spans)
        after_demucs = events[demucs_indices[-1] + 1:]
        self.assertGreaterEqual(after_demucs.count(('release', 'mps')), 2)
        self.assertNotIn(('sleep', 0.015), after_demucs)

    @needs_audio_deps
    def test_demucs_disabled_env_skips_import_and_background(self):
        classifier = Mock(return_value=[{'label': 'music', 'score': 0.7}])
        blocked_demucs = {'demucs': None, 'demucs.pretrained': None, 'demucs.apply': None}
        with (
            clean_env(
                ('PAGELENS_DEMUCS_MIN_SCORE', 'PAGELENS_DEMUCS_MIN_SPAN_SECONDS', 'PAGELENS_DEMUCS_MIN_SECONDS'),
                PAGELENS_ENABLE_DEMUCS='0',
            ),
            patch_modules(blocked_demucs),
        ):
            final = analyze(self.root, Mock(return_value=classifier), Mock(return_value=self.fake_diarizer),
                            self.progress)

        self.assertFalse(final['background'])
        self.assertFalse((self.root / 'background-00000.wav').exists())
        speech_spans = [s for s in final['spans'] if s['kind'] == 'speech']
        self.assertTrue(speech_spans)
        self.assertTrue(all(s.get('music') == 0.7 for s in speech_spans))

    @needs_audio_deps
    def test_demucs_skips_negligible_microblips_and_short_totals(self):
        micro_blips = [turn(i * 0.7, round(i * 0.7 + (0.2 + (i % 3) * 0.1), 2), 'SPEAKER_00') for i in range(11)]
        short_total = [turn(0.0, 1.0, 'SPEAKER_00'), turn(2.0, 3.0, 'SPEAKER_00'), turn(4.0, 5.0, 'SPEAKER_00')]
        blocked_demucs = {'demucs': None, 'demucs.pretrained': None, 'demucs.apply': None}

        for label, turns in (('micro_blips', micro_blips), ('short_total', short_total)):
            with self.subTest(case=label):
                self.full = turns
                classifier = Mock(return_value=[{'label': 'music', 'score': 0.7}])
                with (
                    clean_env(
                        ('PAGELENS_DEMUCS_MIN_SCORE', 'PAGELENS_DEMUCS_MIN_SPAN_SECONDS', 'PAGELENS_DEMUCS_MIN_SECONDS'),
                        PAGELENS_ENABLE_DEMUCS='auto',
                        PAGELENS_DIARIZATION_MODEL=f'gating-{label}',
                    ),
                    patch_modules(blocked_demucs),
                ):
                    final = analyze(self.root, Mock(return_value=classifier), Mock(return_value=self.fake_diarizer),
                                    self.progress)

                self.assertFalse(final['background'])
                self.assertFalse((self.root / 'background-00000.wav').exists())
                speech_spans = [s for s in final['spans'] if s['kind'] == 'speech']
                self.assertEqual(len(speech_spans), len(turns))
                self.assertTrue(all(s.get('music') == 0.7 for s in speech_spans))

    @needs_audio_deps
    def test_demucs_force_runs_on_short_mixed_spans(self):
        import torch

        self.full = [turn(0.0, 0.3, 'SPEAKER_00'), turn(1.0, 1.3, 'SPEAKER_00')]
        model = Mock(sources=['vocals', 'other'])
        model.eval.return_value = model
        apply_model = Mock(side_effect=lambda _m, mix, **kwargs: torch.stack([mix, mix], dim=1))
        modules = {
            'demucs.pretrained': SimpleNamespace(get_model=Mock(return_value=model)),
            'demucs.apply': SimpleNamespace(apply_model=apply_model),
        }
        classifier = Mock(return_value=[{'label': 'music', 'score': 0.7}])
        with (
            clean_env(
                ('PAGELENS_DEMUCS_MIN_SCORE', 'PAGELENS_DEMUCS_MIN_SPAN_SECONDS', 'PAGELENS_DEMUCS_MIN_SECONDS'),
                PAGELENS_ENABLE_DEMUCS='force',
                PAGELENS_DIARIZATION_MODEL='gating-force',
            ),
            patch_modules(modules),
        ):
            final = analyze(self.root, Mock(return_value=classifier), Mock(return_value=self.fake_diarizer),
                            self.progress)

        self.assertEqual(apply_model.call_count, 2)
        self.assertTrue(final['background'])
        self.assertTrue((self.root / 'background-00000.wav').is_file())

    @needs_audio_deps
    def test_demucs_policy_isolates_warm_and_cold_caches(self):
        import torch

        model = Mock(sources=['vocals', 'other'])
        model.eval.return_value = model
        apply_model = Mock(side_effect=lambda _m, mix, **kwargs: torch.stack([mix, mix], dim=1))
        demucs_modules = {
            'demucs.pretrained': SimpleNamespace(get_model=Mock(return_value=model)),
            'demucs.apply': SimpleNamespace(apply_model=apply_model),
        }
        blocked_demucs = {'demucs': None, 'demucs.pretrained': None, 'demucs.apply': None}
        unused_factory = Mock(side_effect=AssertionError('expected cache hit'))
        policy_env_remove = (
            'PAGELENS_DEMUCS_MIN_SCORE', 'PAGELENS_DEMUCS_MIN_SPAN_SECONDS', 'PAGELENS_DEMUCS_MIN_SECONDS',
        )
        background = self.root / 'background-00000.wav'

        # 1. Populate cache with Demucs disabled.
        with (
            clean_env(policy_env_remove, PAGELENS_ENABLE_DEMUCS='0'),
            patch_modules(blocked_demucs),
        ):
            disabled = analyze(self.root, Mock(return_value=Mock(return_value=[{'label': 'music', 'score': 0.7}])),
                               Mock(return_value=self.fake_diarizer), self.progress)
        self.assertFalse(disabled['background'])
        self.assertFalse(background.exists())

        # 2. Default ('auto') must NOT hit the disabled cache and must run Demucs.
        with (
            clean_env(policy_env_remove + ('PAGELENS_ENABLE_DEMUCS',)),
            patch_modules(demucs_modules),
        ):
            enabled = analyze(self.root, Mock(return_value=Mock(return_value=[{'label': 'music', 'score': 0.7}])),
                              Mock(return_value=self.fake_diarizer), self.progress)
        self.assertTrue(enabled['background'])
        self.assertEqual(apply_model.call_count, 3)
        self.assertTrue(background.is_file())
        saved_bg = background.read_bytes()

        # 3. Switching back to '0' hits the disabled warm cache AND clears stale background WAVs.
        with (
            clean_env(policy_env_remove, PAGELENS_ENABLE_DEMUCS='0'),
            patch_modules(blocked_demucs),
        ):
            disabled_warm = analyze(self.root, unused_factory, unused_factory, self.progress)
        self.assertEqual(disabled_warm, disabled)
        self.assertFalse(disabled_warm['background'])
        self.assertFalse(background.exists())

        # 4. Switching back to default hits the enabled warm cache and replays background WAV.
        with clean_env(policy_env_remove + ('PAGELENS_ENABLE_DEMUCS',)):
            enabled_warm = analyze(self.root, unused_factory, unused_factory, self.progress)
        self.assertEqual(enabled_warm, enabled)
        self.assertEqual(background.read_bytes(), saved_bg)

        # 5. Bumping mtime bypasses warm sidecar and verifies cold content-hash cache isolation
        #    also clears stale background WAVs on disabled replay.
        wav = self.root / 'part-00000.wav'
        st = wav.stat()
        os.utime(wav, ns=(st.st_atime_ns, st.st_mtime_ns + 1000))
        with (
            clean_env(policy_env_remove, PAGELENS_ENABLE_DEMUCS='0'),
            patch_modules(blocked_demucs),
        ):
            disabled_cold = analyze(self.root, unused_factory, unused_factory, self.progress)
        self.assertEqual(disabled_cold, disabled)
        self.assertFalse(background.exists())

        st = wav.stat()
        os.utime(wav, ns=(st.st_atime_ns, st.st_mtime_ns + 1000))
        with clean_env(policy_env_remove + ('PAGELENS_ENABLE_DEMUCS',)):
            enabled_cold = analyze(self.root, unused_factory, unused_factory, self.progress)
        self.assertEqual(enabled_cold, enabled)
        self.assertEqual(background.read_bytes(), saved_bg)
        unused_factory.assert_not_called()

        # 6. Reverse order: populating default ('auto') first must not collide with a fresh '0' run,
        #    and the fresh disabled run must remove stale background WAVs left in the directory.
        background.unlink()
        apply_model.reset_mock()
        with (
            clean_env(policy_env_remove + ('PAGELENS_ENABLE_DEMUCS',), PAGELENS_DIARIZATION_MODEL='reverse-cache'),
            patch_modules(demucs_modules),
        ):
            enabled_first = analyze(self.root, Mock(return_value=Mock(return_value=[{'label': 'music', 'score': 0.7}])),
                                    Mock(return_value=self.fake_diarizer), self.progress)
        self.assertTrue(enabled_first['background'])
        self.assertEqual(apply_model.call_count, 3)
        self.assertTrue(background.is_file())

        with (
            clean_env(policy_env_remove, PAGELENS_ENABLE_DEMUCS='0', PAGELENS_DIARIZATION_MODEL='reverse-cache'),
            patch_modules(blocked_demucs),
        ):
            disabled_second = analyze(self.root, Mock(return_value=Mock(return_value=[{'label': 'music', 'score': 0.7}])),
                                      Mock(return_value=self.fake_diarizer), self.progress)
        self.assertFalse(disabled_second['background'])
        self.assertFalse(background.exists())


class MpsWatermarkTest(unittest.TestCase):
    WATERMARK_KEYS = (
        'PYTORCH_MPS_HIGH_WATERMARK_RATIO',
        'PYTORCH_MPS_LOW_WATERMARK_RATIO',
        'PAGELENS_MPS_HIGH_WATERMARK_RATIO',
        'PAGELENS_MPS_LOW_WATERMARK_RATIO',
    )

    def test_defaults_and_custom_pagelens_watermarks(self):
        with clean_env(self.WATERMARK_KEYS):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.35')
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.2')

        with clean_env(self.WATERMARK_KEYS, PAGELENS_MPS_HIGH_WATERMARK_RATIO='0.6', PAGELENS_MPS_LOW_WATERMARK_RATIO='0.25'):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.6')
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.25')

        # high=0.0 disables upper watermark cap without forcing low to 0.0.
        with clean_env(self.WATERMARK_KEYS, PAGELENS_MPS_HIGH_WATERMARK_RATIO='0.0', PAGELENS_MPS_LOW_WATERMARK_RATIO='0.2'):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.0')
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.2')

    def test_invalid_values_fall_back_and_low_above_high_is_clamped(self):
        for bad_high, bad_low in (('nope', 'bad'), ('-0.1', '1.5'), ('nan', 'inf'), ('', '-inf')):
            with self.subTest(high=bad_high, low=bad_low), clean_env(
                self.WATERMARK_KEYS,
                PAGELENS_MPS_HIGH_WATERMARK_RATIO=bad_high,
                PAGELENS_MPS_LOW_WATERMARK_RATIO=bad_low,
            ):
                _cap_mps_watermarks()
                self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.35')
                self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.2')

        with clean_env(self.WATERMARK_KEYS, PAGELENS_MPS_HIGH_WATERMARK_RATIO='0.25', PAGELENS_MPS_LOW_WATERMARK_RATIO='0.4'):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.25')
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.25')

    def test_preserves_external_pytorch_high_and_handles_external_low(self):
        # Externally set HIGH must be preserved without injecting a conflicting LOW.
        with clean_env(self.WATERMARK_KEYS, PYTORCH_MPS_HIGH_WATERMARK_RATIO='0.8'):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.8')
            self.assertNotIn('PYTORCH_MPS_LOW_WATERMARK_RATIO', os.environ)

        with clean_env(self.WATERMARK_KEYS, PYTORCH_MPS_HIGH_WATERMARK_RATIO='0.7', PYTORCH_MPS_LOW_WATERMARK_RATIO='0.15'):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.7')
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.15')

        # External LOW alone exceeding our positive cap must leave HIGH unset.
        with clean_env(self.WATERMARK_KEYS, PYTORCH_MPS_LOW_WATERMARK_RATIO='0.5'):
            _cap_mps_watermarks()
            self.assertNotIn('PYTORCH_MPS_HIGH_WATERMARK_RATIO', os.environ)
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.5')

        # External LOW below our cap is preserved while HIGH gets capped.
        with clean_env(self.WATERMARK_KEYS, PYTORCH_MPS_LOW_WATERMARK_RATIO='0.1'):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.35')
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.1')

        # Preserve external lows that exceed the configured high (including hex/trailing strtod forms).
        for external_low, configured_high in (
            ('0x1p-1', None),
            ('0.5trailing', None),
            ('0.3499999', '0.3499996'),
        ):
            overrides = {'PYTORCH_MPS_LOW_WATERMARK_RATIO': external_low}
            if configured_high is not None:
                overrides['PAGELENS_MPS_HIGH_WATERMARK_RATIO'] = configured_high
            with self.subTest(external_low=external_low, configured_high=configured_high), clean_env(self.WATERMARK_KEYS, **overrides):
                _cap_mps_watermarks()
                self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], external_low)
                self.assertIsNone(os.environ.get('PYTORCH_MPS_HIGH_WATERMARK_RATIO'))

        # Valid full-precision pair (low <= high) preserves full precision without rounding loss.
        with clean_env(
            self.WATERMARK_KEYS,
            PYTORCH_MPS_LOW_WATERMARK_RATIO='0.3500003',
            PAGELENS_MPS_HIGH_WATERMARK_RATIO='0.3500004',
        ):
            _cap_mps_watermarks()
            self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.3500003')
            self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.3500004')

        for external_low in ('0_5', '0x1p-3'):
            with self.subTest(external_low=external_low), clean_env(self.WATERMARK_KEYS, PYTORCH_MPS_LOW_WATERMARK_RATIO=external_low):
                _cap_mps_watermarks()
                self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], external_low)
                self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.35')


class AcceleratorMemoryAndYieldTest(unittest.TestCase):
    def _make_fake_torch(self, events):
        return SimpleNamespace(
            mps=SimpleNamespace(
                synchronize=Mock(side_effect=lambda: events.append('mps.sync')),
                empty_cache=Mock(side_effect=lambda: events.append('mps.empty')),
            ),
            cuda=SimpleNamespace(
                synchronize=Mock(side_effect=lambda: events.append('cuda.sync')),
                empty_cache=Mock(side_effect=lambda: events.append('cuda.empty')),
            ),
        )

    def test_release_accelerator_memory_dispatches_by_device(self):
        for device, expected in (
            ('mps', ['gc', 'mps.sync', 'mps.empty']),
            ('cuda', ['gc', 'cuda.sync', 'cuda.empty']),
            ('cpu', ['gc']),
            ('xpu', ['gc']),
        ):
            with self.subTest(device=device):
                events = []
                fake_torch = self._make_fake_torch(events)
                with patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')):
                    _release_accelerator_memory(fake_torch, device)
                self.assertEqual(events, expected)

    def test_release_accelerator_memory_tolerates_missing_and_raising_methods(self):
        # Missing namespaces and non-callable attributes.
        empty_torch = SimpleNamespace()
        partial_torch = SimpleNamespace(mps=SimpleNamespace(synchronize=None, empty_cache=Mock()))
        with patch('audio_analysis.gc.collect') as collect:
            _release_accelerator_memory(empty_torch, 'mps')
            _release_accelerator_memory(partial_torch, 'mps')
        self.assertEqual(collect.call_count, 2)
        partial_torch.mps.empty_cache.assert_called_once_with()

        # Raising synchronize still attempts empty_cache, and raising empty_cache is swallowed.
        for exc_type in (AttributeError, RuntimeError, AssertionError):
            with self.subTest(exc_type=exc_type.__name__):
                empty_cache = Mock(side_effect=exc_type('cache error'))
                fake_torch = SimpleNamespace(
                    cuda=SimpleNamespace(
                        synchronize=Mock(side_effect=exc_type('sync error')),
                        empty_cache=empty_cache,
                    ),
                )
                with patch('audio_analysis.gc.collect') as collect:
                    _release_accelerator_memory(fake_torch, 'cuda')
                collect.assert_called_once_with()
                empty_cache.assert_called_once_with()

    def test_gpu_yield_and_classify_chunk_env_helpers(self):
        with clean_env(('PAGELENS_GPU_YIELD_MS', 'PAGELENS_CLASSIFY_CHUNK_SIZE')):
            self.assertAlmostEqual(_gpu_yield_seconds(), 0.025)
            self.assertEqual(_classify_chunk_size(), 32)

        with clean_env(PAGELENS_GPU_YIELD_MS='0', PAGELENS_CLASSIFY_CHUNK_SIZE='0'):
            self.assertEqual(_gpu_yield_seconds(), 0.0)
            self.assertEqual(_classify_chunk_size(), 1)

        with clean_env(PAGELENS_GPU_YIELD_MS='-15', PAGELENS_CLASSIFY_CHUNK_SIZE='-4'):
            self.assertEqual(_gpu_yield_seconds(), 0.0)
            self.assertEqual(_classify_chunk_size(), 1)

        with clean_env(PAGELENS_GPU_YIELD_MS='2500', PAGELENS_CLASSIFY_CHUNK_SIZE='12'):
            self.assertEqual(_gpu_yield_seconds(), 1.0)
            self.assertEqual(_classify_chunk_size(), 12)

        with clean_env(PAGELENS_GPU_YIELD_MS='nan', PAGELENS_CLASSIFY_CHUNK_SIZE='bad'):
            self.assertAlmostEqual(_gpu_yield_seconds(), 0.025)
            self.assertEqual(_classify_chunk_size(), 32)

        events = []
        fake_torch = self._make_fake_torch(events)
        with (
            clean_env(PAGELENS_GPU_YIELD_MS='40'),
            patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')),
            patch('audio_analysis.time.sleep', side_effect=lambda sec: events.append(('sleep', sec))),
        ):
            _yield_gpu(fake_torch, 'mps')
        self.assertEqual(events, ['gc', 'mps.sync', 'mps.empty', ('sleep', 0.04)])

        events.clear()
        with (
            clean_env(PAGELENS_GPU_YIELD_MS='0'),
            patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')),
            patch('audio_analysis.time.sleep') as sleep,
        ):
            _yield_gpu(fake_torch, 'mps')
        self.assertEqual(events, ['gc', 'mps.sync', 'mps.empty'])
        sleep.assert_not_called()

    def test_classify_chunks_yields_and_releases_on_mps(self):
        events = []
        fake_torch = self._make_fake_torch(events)
        inputs = [{'id': i} for i in range(5)]

        def run_batch(chunk, *, top_k, batch_size):
            self.assertIsNone(top_k)
            self.assertEqual(batch_size, 8)
            events.append(('chunk', [item['id'] for item in chunk]))
            return [[{'label': 'speech', 'score': float(item['id'])}] for item in chunk]

        classifier = Mock(side_effect=run_batch)
        pipeline = Mock(return_value=classifier)
        with (
            clean_env(PAGELENS_CLASSIFY_CHUNK_SIZE='2', PAGELENS_GPU_YIELD_MS='40'),
            patch_modules({'torch': fake_torch, 'transformers': SimpleNamespace(pipeline=pipeline)}),
            patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')),
            patch('audio_analysis.time.sleep', side_effect=lambda sec: events.append(('sleep', sec))),
        ):
            results = _classify(inputs, None, 'mps')

        self.assertEqual([r[0]['score'] for r in results], [0.0, 1.0, 2.0, 3.0, 4.0])
        self.assertEqual(events, [
            ('chunk', [0, 1]), 'gc', 'mps.sync', 'mps.empty', ('sleep', 0.04),
            ('chunk', [2, 3]), 'gc', 'mps.sync', 'mps.empty', ('sleep', 0.04),
            ('chunk', [4]), 'gc', 'mps.sync', 'mps.empty',
        ])

    def test_classify_zero_yield_small_inputs_and_cpu_skip_sleep(self):
        # PAGELENS_GPU_YIELD_MS=0 still chunks and releases MPS cache, but never sleeps.
        events = []
        fake_torch = self._make_fake_torch(events)
        inputs = [{'id': i} for i in range(5)]
        classifier = Mock(side_effect=lambda chunk, *, top_k, batch_size: [
            [{'label': 'speech', 'score': 1.0}] for _ in chunk
        ])
        with (
            clean_env(PAGELENS_CLASSIFY_CHUNK_SIZE='2', PAGELENS_GPU_YIELD_MS='0'),
            patch_modules({'torch': fake_torch, 'transformers': SimpleNamespace(pipeline=Mock(return_value=classifier))}),
            patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')),
            patch('audio_analysis.time.sleep') as sleep,
        ):
            results = _classify(inputs, None, 'mps')
        self.assertEqual(len(results), 5)
        self.assertEqual([len(call.args[0]) for call in classifier.call_args_list], [2, 2, 1])
        self.assertTrue(all(call.kwargs == {'top_k': None, 'batch_size': 8} for call in classifier.call_args_list))
        self.assertEqual(events.count('mps.empty'), 3)
        sleep.assert_not_called()

        # Small inputs (<= chunk_size): single call, zero sleep.
        events.clear()
        small_inputs = [{'id': i} for i in range(3)]
        classifier.reset_mock()
        with (
            clean_env(PAGELENS_CLASSIFY_CHUNK_SIZE='3', PAGELENS_GPU_YIELD_MS='40'),
            patch_modules({'torch': fake_torch, 'transformers': SimpleNamespace(pipeline=Mock(return_value=classifier))}),
            patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')),
            patch('audio_analysis.time.sleep') as sleep,
        ):
            results = _classify(small_inputs, None, 'mps')
        self.assertEqual(len(results), 3)
        classifier.assert_called_once_with(small_inputs, top_k=None, batch_size=8)
        self.assertEqual(events, ['gc', 'mps.sync', 'mps.empty'])
        sleep.assert_not_called()

        # CPU chunking does not sleep or touch MPS/CUDA.
        events.clear()
        classifier.reset_mock()
        with (
            clean_env(PAGELENS_CLASSIFY_CHUNK_SIZE='2', PAGELENS_GPU_YIELD_MS='40'),
            patch_modules({'torch': fake_torch, 'transformers': SimpleNamespace(pipeline=Mock(return_value=classifier))}),
            patch('audio_analysis.gc.collect', side_effect=lambda: events.append('gc')),
            patch('audio_analysis.time.sleep') as sleep,
        ):
            results = _classify(inputs, None, 'cpu')
        self.assertEqual(len(results), 5)
        self.assertEqual([len(call.args[0]) for call in classifier.call_args_list], [2, 2, 1])
        self.assertEqual(events, ['gc'])
        sleep.assert_not_called()


class DiarizerBatchConfigTest(unittest.TestCase):
    def test_lowers_int_batches_on_mps_and_respects_overrides(self):
        with clean_env(('PAGELENS_DIARIZATION_BATCH_SIZE',)):
            diarizer = SimpleNamespace(segmentation_batch_size=32, embedding_batch_size=16)
            _configure_diarizer_batches(diarizer, 'mps')
            self.assertEqual((diarizer.segmentation_batch_size, diarizer.embedding_batch_size), (8, 8))

            already_small = SimpleNamespace(segmentation_batch_size=4, embedding_batch_size=8)
            _configure_diarizer_batches(already_small, 'mps')
            self.assertEqual((already_small.segmentation_batch_size, already_small.embedding_batch_size), (4, 8))

        with clean_env(PAGELENS_DIARIZATION_BATCH_SIZE='6'):
            diarizer = SimpleNamespace(segmentation_batch_size=32, embedding_batch_size=32)
            _configure_diarizer_batches(diarizer, 'mps')
            self.assertEqual((diarizer.segmentation_batch_size, diarizer.embedding_batch_size), (6, 6))

        for raw, expected in (('0', 1), ('-3', 1), ('bad', 8)):
            with self.subTest(raw=raw), clean_env(PAGELENS_DIARIZATION_BATCH_SIZE=raw):
                diarizer = SimpleNamespace(segmentation_batch_size=32, embedding_batch_size=32)
                _configure_diarizer_batches(diarizer, 'mps')
                self.assertEqual((diarizer.segmentation_batch_size, diarizer.embedding_batch_size), (expected, expected))

    def test_skips_non_int_bool_subclass_and_missing_attrs(self):
        class IntSubclass(int):
            pass

        with clean_env(PAGELENS_DIARIZATION_BATCH_SIZE='1'):
            bool_and_float = SimpleNamespace(segmentation_batch_size=True, embedding_batch_size=32.0)
            _configure_diarizer_batches(bool_and_float, 'mps')
            self.assertIs(bool_and_float.segmentation_batch_size, True)
            self.assertEqual(bool_and_float.embedding_batch_size, 32.0)

            str_and_subclass = SimpleNamespace(segmentation_batch_size='32', embedding_batch_size=IntSubclass(32))
            _configure_diarizer_batches(str_and_subclass, 'mps')
            self.assertEqual(str_and_subclass.segmentation_batch_size, '32')
            self.assertIsInstance(str_and_subclass.embedding_batch_size, IntSubclass)
            self.assertEqual(str_and_subclass.embedding_batch_size, 32)

            mock_diarizer = Mock()
            original_seg = mock_diarizer.segmentation_batch_size
            _configure_diarizer_batches(mock_diarizer, 'mps')
            self.assertIs(mock_diarizer.segmentation_batch_size, original_seg)

            missing = SimpleNamespace(segmentation_batch_size=32)
            _configure_diarizer_batches(missing, 'mps')
            self.assertEqual(missing.segmentation_batch_size, 1)
            self.assertFalse(hasattr(missing, 'embedding_batch_size'))

    def test_leaves_cpu_and_cuda_untouched_unless_explicitly_requested(self):
        with clean_env(('PAGELENS_DIARIZATION_BATCH_SIZE',)):
            for device in ('cpu', 'cuda'):
                diarizer = SimpleNamespace(segmentation_batch_size=32, embedding_batch_size=32)
                _configure_diarizer_batches(diarizer, device)
                self.assertEqual((diarizer.segmentation_batch_size, diarizer.embedding_batch_size), (32, 32))

        with clean_env(PAGELENS_DIARIZATION_BATCH_SIZE='not-an-int'):
            diarizer = SimpleNamespace(segmentation_batch_size=32, embedding_batch_size=32)
            _configure_diarizer_batches(diarizer, 'cpu')
            self.assertEqual((diarizer.segmentation_batch_size, diarizer.embedding_batch_size), (32, 32))

        with clean_env(PAGELENS_DIARIZATION_BATCH_SIZE='4'):
            diarizer = SimpleNamespace(segmentation_batch_size=32, embedding_batch_size=32)
            _configure_diarizer_batches(diarizer, 'cpu')
            self.assertEqual((diarizer.segmentation_batch_size, diarizer.embedding_batch_size), (4, 4))


class DemucsGatingUnitTest(unittest.TestCase):
    POLICY_KEYS = (
        'PAGELENS_ENABLE_DEMUCS',
        'PAGELENS_DEMUCS_MIN_SCORE',
        'PAGELENS_DEMUCS_MIN_SPAN_SECONDS',
        'PAGELENS_DEMUCS_MIN_SECONDS',
    )

    def test_demucs_policy_modes_thresholds_and_tags(self):
        with clean_env(self.POLICY_KEYS):
            default_policy = _demucs_policy()
        self.assertEqual(default_policy, {
            'mode': 'auto',
            'min_score': 0.15,
            'min_span_seconds': 0.5,
            'min_seconds': 5.0,
        })

        for raw, expected_mode in (
            ('0', 'off'), ('false', 'off'), (' OFF ', 'off'), ('no', 'off'),
            ('force', 'force'), (' ALWAYS ', 'force'),
            ('auto', 'auto'), ('1', 'auto'), ('true', 'auto'), ('', 'auto'),
        ):
            with self.subTest(raw=raw), clean_env(self.POLICY_KEYS, PAGELENS_ENABLE_DEMUCS=raw):
                self.assertEqual(_demucs_policy()['mode'], expected_mode)

        with clean_env(
            self.POLICY_KEYS,
            PAGELENS_DEMUCS_MIN_SCORE='1.5',
            PAGELENS_DEMUCS_MIN_SPAN_SECONDS='-1.0',
            PAGELENS_DEMUCS_MIN_SECONDS='-5.0',
        ):
            self.assertEqual(_demucs_policy(), {
                'mode': 'auto',
                'min_score': 1.0,
                'min_span_seconds': 0.0,
                'min_seconds': 0.0,
            })

        with clean_env(
            self.POLICY_KEYS,
            PAGELENS_DEMUCS_MIN_SCORE='nan',
            PAGELENS_DEMUCS_MIN_SPAN_SECONDS='bad',
            PAGELENS_DEMUCS_MIN_SECONDS='inf',
        ):
            self.assertEqual(_demucs_policy(), default_policy)

        off_policy = {**default_policy, 'mode': 'off'}
        self.assertNotEqual(_demucs_policy_tag(default_policy), _demucs_policy_tag(off_policy))

    def test_select_demucs_spans_gating_rules(self):
        auto_policy = {'mode': 'auto', 'min_score': 0.15, 'min_span_seconds': 0.5, 'min_seconds': 5.0}
        off_policy = {**auto_policy, 'mode': 'off'}
        force_policy = {**auto_policy, 'mode': 'force'}

        long_speech = [{'start': 0.0, 'end': 8.0, 'kind': 'speech', 'music': 0.7}]
        self.assertEqual(_select_demucs_spans(long_speech, off_policy), [])
        self.assertEqual(_select_demucs_spans(long_speech, auto_policy), long_speech)

        # 11 tiny 0.2s-0.4s micro-blips (typical talk video false positives) are skipped.
        micro_blips = [
            {'start': float(i), 'end': i + (0.2 + (i % 3) * 0.1), 'kind': 'speech', 'music': 0.7}
            for i in range(11)
        ]
        self.assertEqual(_select_demucs_spans(micro_blips, auto_policy), [])
        self.assertEqual(_select_demucs_spans(micro_blips, force_policy), micro_blips)

        # Even many < 0.5s blips summing to >= 5.0s are rejected individually.
        many_tiny = [{'start': float(i), 'end': i + 0.3, 'kind': 'speech', 'music': 0.7} for i in range(25)]
        self.assertEqual(_select_demucs_spans(many_tiny, auto_policy), [])

        # Spans >= 0.5s whose total is < 5.0s are skipped in auto, kept in force.
        short_total = [{'start': i * 2.0, 'end': i * 2.0 + 1.0, 'kind': 'speech', 'music': 0.7} for i in range(4)]
        self.assertEqual(_select_demucs_spans(short_total, auto_policy), [])
        self.assertEqual(_select_demucs_spans(short_total, force_policy), short_total)

        # Floating-point boundary: 0.7 - 0.2 == 0.49999999999999994 (exact 8,000 samples at 16 kHz)
        # must satisfy min_span_seconds=0.5 and 10 such spans must satisfy min_seconds=5.0.
        fp_boundary_spans = [
            {'start': float(i) + 0.2, 'end': float(i) + 0.7, 'kind': 'speech', 'music': 0.25}
            for i in range(10)
        ]
        self.assertEqual(_select_demucs_spans(fp_boundary_spans, auto_policy), fp_boundary_spans)

        # Mixed bag: keeps only qualifying speech spans meeting score & duration thresholds.
        mixed_spans = [
            {'start': 0.0, 'end': 2.0, 'kind': 'speech', 'music': 0.2},
            {'start': 2.0, 'end': 2.3, 'kind': 'speech', 'music': 0.9},
            {'start': 3.0, 'end': 6.0, 'kind': 'speech', 'music': 0.15},
            {'start': 6.0, 'end': 9.0, 'kind': 'speech', 'music': 0.14},
            {'start': 9.0, 'end': 14.0, 'kind': 'music', 'music': 0.95},
        ]
        self.assertEqual(_select_demucs_spans(mixed_spans, auto_policy), [mixed_spans[0], mixed_spans[2]])
        self.assertEqual(_select_demucs_spans(mixed_spans, force_policy), [mixed_spans[0], mixed_spans[1], mixed_spans[2]])


class ProcessPriorityTest(unittest.TestCase):
    def test_lower_process_priority_clamps_nice_and_calls_darwin_ioprio(self):
        for raw, expected in ((None, 10), ('6', 6), ('25', 19), ('invalid', 10)):
            with self.subTest(raw=raw):
                libc = Mock()
                with (
                    clean_env(('PAGELENS_ANALYSIS_NICE',), PAGELENS_ANALYSIS_NICE=raw),
                    patch('audio_analysis.os.nice') as nice,
                    patch('audio_analysis.sys.platform', 'darwin'),
                    patch('ctypes.CDLL', return_value=libc) as cdll,
                ):
                    _lower_process_priority()
                nice.assert_called_once_with(expected)
                cdll.assert_called_once_with(None)
                libc.setiopolicy_np.assert_called_once_with(0, 0, 4)

        # Non-macOS skips ctypes.CDLL / setiopolicy_np.
        with (
            clean_env(('PAGELENS_ANALYSIS_NICE',)),
            patch('audio_analysis.os.nice') as nice,
            patch('audio_analysis.sys.platform', 'linux'),
            patch('ctypes.CDLL') as cdll,
        ):
            _lower_process_priority()
        nice.assert_called_once_with(10)
        cdll.assert_not_called()

    def test_lower_process_priority_zero_or_negative_skips_nice_and_ioprio(self):
        for raw in ('0', '-5'):
            with self.subTest(raw=raw):
                with (
                    clean_env(PAGELENS_ANALYSIS_NICE=raw),
                    patch('audio_analysis.os.nice') as nice,
                    patch('audio_analysis.sys.platform', 'darwin'),
                    patch('ctypes.CDLL') as cdll,
                ):
                    _lower_process_priority()
                nice.assert_not_called()
                cdll.assert_not_called()

    def test_lower_process_priority_handles_oserror_and_ioprio_errors_cleanly(self):
        libc = Mock()
        with (
            clean_env(PAGELENS_ANALYSIS_NICE='10'),
            patch('audio_analysis.os.nice', side_effect=OSError('permission denied')) as nice,
            patch('audio_analysis.sys.platform', 'darwin'),
            patch('ctypes.CDLL', return_value=libc) as cdll,
        ):
            _lower_process_priority()
        nice.assert_called_once_with(10)
        cdll.assert_called_once_with(None)
        libc.setiopolicy_np.assert_called_once_with(0, 0, 4)

        with (
            clean_env(PAGELENS_ANALYSIS_NICE='10'),
            patch('audio_analysis.os.nice', side_effect=AttributeError('no nice')),
            patch('audio_analysis.sys.platform', 'darwin'),
            patch('ctypes.CDLL', side_effect=OSError('no libc')),
        ):
            _lower_process_priority()


if __name__ == '__main__':
    unittest.main()
