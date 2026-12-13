#!/usr/bin/env python3
"""Local speaker/activity analysis. Audio never leaves the media helper.
Model weights are downloaded from Hugging Face; HF_TOKEN is read only here.
"""
import argparse
import hashlib
import json
import os
import shutil
import tempfile
import time
import wave
from collections import defaultdict
from pathlib import Path


def partition(turns, duration):
    """Keep original time, including overlapping and unassigned intervals."""
    boundaries = sorted({0.0, duration, *(max(0., min(duration, float(t[k]))) for t in turns for k in ('start', 'end'))})
    spans = []
    for start, end in zip(boundaries, boundaries[1:]):
        if end <= start:
            continue
        speakers = sorted({t['speaker'] for t in turns if t['start'] < end and t['end'] > start})
        item = {'start': start, 'end': end, 'speaker': speakers[0] if len(speakers) == 1 else None,
                'speakers': speakers, 'overlap': len(speakers) > 1, 'kind': 'speech' if speakers else 'unknown'}
        if spans and all(spans[-1][k] == item[k] for k in ('speaker', 'speakers', 'overlap', 'kind')):
            spans[-1]['end'] = end
        else:
            spans.append(item)
    return spans


def align_speaker_labels(base_turns, target_turns, window_end=None):
    """Keep opening-window speaker IDs when a longer run changes the labels."""
    overlaps = defaultdict(float)
    for base in base_turns:
        for target in target_turns:
            start = max(base['start'], target['start'])
            end = min(base['end'], target['end'])
            if window_end is not None:
                start = max(0., start)
                end = min(window_end, end)
            if end > start:
                overlaps[base['speaker'], target['speaker']] += end - start

    remapped = {}
    matched_base = set()
    for (base, target), _ in sorted(overlaps.items(), key=lambda pair: (-pair[1], pair[0])):
        if base not in matched_base and target not in remapped:
            remapped[target] = base
            matched_base.add(base)

    base_labels = {turn['speaker'] for turn in base_turns}
    target_labels = {turn['speaker'] for turn in target_turns}
    reserved = base_labels | target_labels
    next_id = 0
    for target in sorted(target_labels - remapped.keys()):
        if target not in base_labels:
            remapped[target] = target
            continue
        while f'SPEAKER_{next_id:02d}' in reserved:
            next_id += 1
        remapped[target] = f'SPEAKER_{next_id:02d}'
        reserved.add(remapped[target])

    return [{**turn, 'speaker': remapped[turn['speaker']]} for turn in target_turns]


def _sanitize_tls_env():
    for key in ('REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'AWS_CA_BUNDLE', 'PIP_CERT'):
        value = os.environ.get(key)
        if value and not Path(value).is_file():
            os.environ.pop(key, None)


def _is_network_or_tls_error(exc):
    text = f'{type(exc).__name__}: {exc}'.lower()
    return any(tok in text for tok in (
        'ssl', 'tls', 'certificate', 'proxy', 'connection', 'timeout',
        'offline', 'huggingface', 'urlopen', 'http',
    ))


def _with_hf_offline_fallback(loader):
    try:
        return loader()
    except Exception as exc:
        if os.environ.get('HF_HUB_OFFLINE') == '1' or not _is_network_or_tls_error(exc):
            raise
        previous = os.environ.get('HF_HUB_OFFLINE')
        os.environ['HF_HUB_OFFLINE'] = '1'
        try:
            return loader()
        finally:
            if previous is None:
                os.environ.pop('HF_HUB_OFFLINE', None)
            else:
                os.environ['HF_HUB_OFFLINE'] = previous


def _select_device(torch):
    requested = os.environ.get('PAGELENS_AUDIO_DEVICE', '').strip().lower()
    if requested in ('cpu', 'mps', 'cuda'):
        return requested
    if torch.cuda.is_available():
        return 'cuda'
    mps = getattr(torch.backends, 'mps', None)
    return 'mps' if mps and mps.is_available() else 'cpu'


def _write_json_atomic(path, payload):
    path = Path(path)
    output = tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                         prefix=path.name + '.', suffix='.tmp', delete=False)
    temporary = Path(output.name)
    try:
        with output:
            json.dump(payload, output)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def _read_part(path, np, sf):
    if sf is not None:
        data, rate = sf.read(path, dtype='float32')
        if rate != 16000 or data.ndim != 1:
            raise ValueError('Expected 16kHz mono WAV')
        return data
    with wave.open(str(path), 'rb') as pcm:
        if pcm.getframerate() != 16000 or pcm.getnchannels() != 1 or pcm.getsampwidth() != 2:
            raise ValueError('Expected 16kHz mono PCM-16 WAV')
        return np.frombuffer(pcm.readframes(pcm.getnframes()), dtype='<i2').astype('float32') / 32768


def _diarize(diarizer, torch, audio):
    output = diarizer({'waveform': torch.from_numpy(audio).unsqueeze(0), 'sample_rate': 16000})
    return [{'start': turn.start, 'end': turn.end, 'speaker': str(speaker)}
            for turn, _, speaker in output.speaker_diarization.itertracks(yield_label=True)]


def _classify(inputs, classifier_factory, device):
    model = 'MIT/ast-finetuned-audioset-10-10-0.4593'
    if classifier_factory is None:
        from transformers import pipeline
        try:
            classifier = _with_hf_offline_fallback(lambda: pipeline('audio-classification', model=model, device=device))
        except Exception:
            if device == 'cpu':
                raise
        else:
            try:
                return classifier(inputs, top_k=None, batch_size=8)
            except Exception:
                if device == 'cpu':
                    return [classifier(item, top_k=None) for item in inputs]
                del classifier
        classifier_factory = lambda task, **kwargs: _with_hf_offline_fallback(lambda: pipeline(task, **kwargs))
    classifier = classifier_factory('audio-classification', model=model, device=-1)
    return [classifier(item, top_k=None) for item in inputs]


_NATIVE_THREAD_VARS = (
    'OMP_NUM_THREADS',
    'MKL_NUM_THREADS',
    'OPENBLAS_NUM_THREADS',
    'NUMEXPR_NUM_THREADS',
    'VECLIB_MAXIMUM_THREADS',
)


def _cap_native_threads():
    # OpenMP/BLAS pools initialize on the first numpy or torch import.
    cap = os.environ.get('PAGELENS_ANALYSIS_THREADS', '2')
    for key in _NATIVE_THREAD_VARS:
        os.environ.setdefault(key, cap)


def _analysis_max_threads():
    raw = os.environ.get('PAGELENS_ANALYSIS_THREADS', '2') or '2'
    try:
        requested = int(raw)
    except (TypeError, ValueError):
        requested = 2
    return max(1, min(requested, os.cpu_count() or 1))


def _configure_torch_threads(torch):
    torch.set_num_threads(_analysis_max_threads())
    try:
        torch.set_num_interop_threads(1)
    except RuntimeError:
        pass


def _analysis_cache_dir():
    return Path.home() / '.cache/pagelens-media/analysis'


def _part_identity(files, model_name):
    parts = []
    for file in files:
        st = file.stat()
        parts.append({
            'name': file.name,
            'dev': st.st_dev,
            'ino': st.st_ino,
            'size': st.st_size,
            'mtime_ns': st.st_mtime_ns,
        })
    return {'model_name': model_name, 'parts': parts}


def _sidecar_path(identity):
    raw = json.dumps(identity, sort_keys=True, separators=(',', ':')).encode()
    digest = hashlib.sha256(raw).hexdigest()
    return _analysis_cache_dir() / 'sidecars' / f'{digest}.json'


def _cached_analysis(cache, file_count):
    try:
        if not cache.is_file() or time.time() - cache.stat().st_mtime >= 7 * 86400:
            return None
        cached = json.loads(cache.read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return None
    if not isinstance(cached, dict):
        return None
    if cached.get('background') and not all(cache.with_name(cache.stem + f'-bg-{i}.wav').is_file() for i in range(file_count)):
        return None
    return cached


def _replay_cached(cached, cache, root, files, progress_path):
    if cached.get('background'):
        for i in range(len(files)):
            shutil.copyfile(cache.with_name(cache.stem + f'-bg-{i}.wav'), root / f'background-{i:05d}.wav')
    if progress_path is not None:
        _write_json_atomic(progress_path, cached)
    return cached


def _load_warm_cache(files, model_name):
    """Skip PCM reads when part size/mtime still point at a fresh analysis JSON."""
    try:
        identity = _part_identity(files, model_name)
        sidecar = _sidecar_path(identity)
        if not sidecar.is_file():
            return None
        record = json.loads(sidecar.read_text(encoding='utf-8'))
        if record.get('identity') != identity:
            return None
        cache_name = record.get('cache_name')
        if not isinstance(cache_name, str) or not cache_name:
            return None
        cache = _analysis_cache_dir() / f'{cache_name}.json'
        cached = _cached_analysis(cache, len(files))
        if cached is None:
            return None
        return cached, cache
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return None


def _write_part_sidecar(files, model_name, cache_name):
    try:
        identity = _part_identity(files, model_name)
        sidecar = _sidecar_path(identity)
        sidecar.parent.mkdir(parents=True, exist_ok=True)
        _write_json_atomic(sidecar, {'identity': identity, 'cache_name': cache_name})
    except (OSError, TypeError, ValueError):
        return


def analyze(root, classifier_factory=None, diarizer_factory=None, progress_path=None, partial_seconds=None):
    _sanitize_tls_env()
    _cap_native_threads()
    root = Path(root)
    files = sorted(root.glob('part-*.wav'))
    model_name = os.environ.get('PAGELENS_DIARIZATION_MODEL', 'pyannote/speaker-diarization-community-1')
    warm = _load_warm_cache(files, model_name)
    if warm is not None:
        cached, cache = warm
        return _replay_cached(cached, cache, root, files, progress_path)

    import numpy as np
    try:
        import soundfile as sf
    except ImportError:
        sf = None

    chunks = [_read_part(file, np, sf) for file in files]
    part_lengths = [len(chunk) for chunk in chunks]
    audio = np.concatenate(chunks)
    del chunks
    fingerprint = hashlib.sha256(audio.tobytes()).hexdigest()
    cache_name = hashlib.sha256((fingerprint + model_name + ':2').encode()).hexdigest()
    cache = _analysis_cache_dir() / (cache_name + '.json')
    cached = _cached_analysis(cache, len(files))
    if cached is not None:
        _write_part_sidecar(files, model_name, cache_name)
        return _replay_cached(cached, cache, root, files, progress_path)

    import torch
    _configure_torch_threads(torch)
    device = _select_device(torch)
    if diarizer_factory is None:
        os.environ.setdefault('PYANNOTE_METRICS_ENABLED', '0')
        from pyannote.audio import Pipeline
        diarizer = _with_hf_offline_fallback(lambda: Pipeline.from_pretrained(model_name, token=os.environ.get('HF_TOKEN')))
    else:
        diarizer = diarizer_factory(model_name, token=os.environ.get('HF_TOKEN'))
    move_diarizer = getattr(diarizer, 'to', None)
    diarization_device = device if move_diarizer is not None else 'cpu'
    if move_diarizer is not None:
        try:
            move_diarizer(torch.device(diarization_device))
        except Exception:
            if diarization_device == 'cpu':
                raise
            diarization_device = 'cpu'
            move_diarizer(torch.device('cpu'))

    def diarize(samples):
        nonlocal diarization_device
        try:
            return _diarize(diarizer, torch, samples)
        except Exception:
            if diarization_device == 'cpu':
                raise
            diarization_device = 'cpu'
            move_diarizer(torch.device('cpu'))
        return _diarize(diarizer, torch, samples)

    total_duration = len(audio) / 16000
    partial_window = float(partial_seconds if partial_seconds is not None else os.environ.get('PAGELENS_PARTIAL_SECONDS', '240'))
    partial_turns = []

    def milestone(stage, revision, spans, background=False):
        return {'version': 2, 'stage': stage, 'complete': stage == 'complete', 'revision': revision,
                'background': background, 'fingerprint': fingerprint, 'duration': total_duration, 'spans': spans}

    if progress_path is not None and partial_window > 0 and total_duration > partial_window * 1.25:
        opening_turns = diarize(audio[:round(partial_window * 16000)])
        partial_turns = [{**turn, 'end': min(turn['end'], partial_window)}
                         for turn in opening_turns if turn['start'] < partial_window]
        _write_json_atomic(progress_path, milestone('partial', 1, partition(partial_turns, total_duration)))

    turns = diarize(audio)
    if partial_turns:
        turns = align_speaker_labels(partial_turns, turns, window_end=partial_window)
    spans = partition(turns, total_duration)
    if progress_path is not None:
        _write_json_atomic(progress_path, milestone('diarized', 2, spans))

    result = []
    inputs = []
    classifiable = []
    for span in spans:
        # Classify bounded windows; never use energy alone to label music.
        cursor = span['start']
        while cursor < span['end']:
            end = min(span['end'], cursor + 10)
            samples = audio[round(cursor * 16000):round(end * 16000)]
            item = {**span, 'start': cursor, 'end': end}
            rms = float(np.sqrt(np.mean(samples * samples))) if len(samples) else 0
            if rms < 4 / 32768 and (not len(samples) or float(np.max(np.abs(samples))) < 8 / 32768):
                item.update(kind='silence', speaker=None, speakers=[], overlap=False)
            elif len(samples) >= 1600:
                inputs.append({'array': samples, 'sampling_rate': 16000})
                classifiable.append(item)
            result.append(item)
            cursor = end

    if inputs:
        for item, scores in zip(classifiable, _classify(inputs, classifier_factory, device), strict=True):
            speech = max((x['score'] for x in scores if any(s in x['label'].lower() for s in ('speech', 'conversation', 'narration', 'whisper', 'singing', 'vocal'))), default=0)
            music = max((x['score'] for x in scores if x['label'].lower() == 'music'), default=0)
            item['music'] = music
            # Ambiguity stays in the ASR path, not silently discarded.
            if not item['speakers'] and music >= .65 and speech < .05:
                item['kind'] = 'music'

    mixed = [s for s in result if s['kind'] == 'speech' and s.get('music', 0) >= .1]
    if mixed:
        from demucs.pretrained import get_model
        from demucs.apply import apply_model
        from scipy.signal import resample_poly
        model = get_model('htdemucs').eval()
        separation_device = device
        background = np.zeros_like(audio)
        for interval in result:
            if interval['kind'] == 'music':
                start, end = round(interval['start'] * 16000), round(interval['end'] * 16000)
                background[start:end] = audio[start:end]
        for span in mixed:
            start, end = round(span['start'] * 16000), round(span['end'] * 16000)
            lo, hi = max(0, start - 32000), min(len(audio), end + 32000)
            resampled = resample_poly(audio[lo:hi], 441, 160).astype('float32')
            tensor = torch.from_numpy(resampled).repeat(2, 1).unsqueeze(0)
            mean = tensor.mean()
            scale = tensor.std().clamp_min(1e-6)
            normalized = (tensor - mean) / scale
            with torch.inference_mode():
                try:
                    stems = apply_model(model, normalized, device=separation_device, shifts=0, split=True, progress=False)[0]
                except Exception:
                    if separation_device == 'cpu':
                        raise
                    separation_device = 'cpu'
                    model.cpu()
                    stems = apply_model(model, normalized, device='cpu', shifts=0, split=True, progress=False)[0]
                stems = stems.cpu() * scale + mean
            accompaniment = sum(stems[i] for i, name in enumerate(model.sources) if name != 'vocals').mean(dim=0).numpy()
            separated = resample_poly(accompaniment, 160, 441)
            offset = start - lo
            background[start:end] = separated[offset:offset + end - start]
        cursor = 0
        cache.parent.mkdir(parents=True, exist_ok=True)
        for i, count in enumerate(part_lengths):
            path = root / f'background-{i:05d}.wav'
            samples = background[cursor:cursor + count]
            if sf is not None:
                sf.write(path, samples, 16000, subtype='PCM_16')
            else:
                pcm = np.clip(np.floor(samples * 32768), -32768, 32767).astype('<i2')
                with wave.open(str(path), 'wb') as wav:
                    wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                    wav.writeframes(pcm.tobytes())
            shutil.copyfile(path, cache.with_name(cache.stem + f'-bg-{i}.wav'))
            cursor += count
    payload = milestone('complete', 3, result, background=bool(mixed))
    cache.parent.mkdir(parents=True, exist_ok=True)
    _write_json_atomic(cache, payload)
    _write_part_sidecar(files, model_name, cache_name)
    if progress_path is not None:
        _write_json_atomic(progress_path, payload)
    return payload


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('directory')
    parser.add_argument('output')
    args = parser.parse_args()
    analyze(args.directory, progress_path=args.output)
