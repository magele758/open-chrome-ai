#!/usr/bin/env python3
"""PageLens full-media bridge. Standard library + yt-dlp + ffmpeg, loopback only."""
import argparse
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

JOBS = {}
LOCK = threading.RLock()
PART_SECONDS = 300
# Bump when cue segmentation changes; cached cues from older parsers are refetched.
SUBTITLE_VERSION = 5
DEFAULT_PORT = 18789
SERVICE = 'pagelens-media'
CONDA_ENV = 'pagelens-media'
PORT = DEFAULT_PORT
CACHE_DIR = Path.home() / '.cache' / SERVICE
CACHE_RESERVED_NAMES = {'analysis'}
CACHE_MAX_AGE_SECONDS = 7 * 86400
CACHE_LABEL_RE = re.compile(r'[^a-zA-Z0-9._-]+')


def sanitize_event_error(exc, limit=240):
    text = re.sub(r'(?:https?|wss?)://\S+|hf_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{4,}|plk_[A-Za-z0-9_-]{4,}', '[redacted]', str(exc), flags=re.IGNORECASE)
    text = re.sub(
        r'(\bauthorization\s*[:=]\s*)(?:basic|bearer|digest|token|apikey)\s+\S+',
        r'\1[redacted]',
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(
        r'(\b(?:set-)?cookie\s*[:=]\s*)[^\r\n"\'{}]+',
        r'\1[redacted]',
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(
        r'((?:x-api-key|api[\s._-]?key|authorization|cookie|password|passwd|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token)\s*[=:]\s*)(?:"[^"]*"|\'[^\']*\'|\S+)',
        r'\1[redacted]',
        text,
        flags=re.IGNORECASE,
    )
    text = re.sub(r'\s+', ' ', text).strip()
    return text[:limit]


def log_event(data, **fields):
    try:
        if isinstance(data, str) and fields:
            data = {'event': data, **fields}
        if isinstance(data, dict) and 'time' not in data:
            data = {'time': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), **data}
        msg = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
        sys.stdout.write(msg + '\n')
        sys.stdout.flush()
    except (BrokenPipeError, OSError):
        pass


def conda_prefixes():
    prefixes = []
    if os.environ.get('CONDA_PREFIX'):
        prefixes.append(os.environ['CONDA_PREFIX'])
    bases = []
    if os.environ.get('CONDA_EXE'):
        bases.append(Path(os.environ['CONDA_EXE']).resolve().parent.parent)
    bases.extend((
        Path('/opt/homebrew/Caskroom/miniconda/base'),
        Path('/usr/local/Caskroom/miniconda/base'),
        Path.home() / 'miniconda3',
        Path.home() / 'anaconda3',
        Path.home() / 'miniforge3',
        Path.home() / 'mambaforge',
    ))
    seen = set()
    ordered = []
    for base in bases:
        if not base.is_dir():
            continue
        candidates = [base]
        envs = base / 'envs'
        if envs.is_dir():
            candidates.extend(p for p in sorted(envs.iterdir()) if p.is_dir())
        for candidate in candidates:
            key = str(candidate)
            if key in seen:
                continue
            seen.add(key)
            # Prefer the dedicated helper env when looking up binaries.
            if candidate.name == CONDA_ENV:
                ordered.insert(0, key)
            else:
                ordered.append(key)
    for prefix in prefixes:
        if prefix not in seen:
            ordered.insert(0, prefix)
    return ordered


def sanitize_tls_env():
    for key in ('REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'AWS_CA_BUNDLE', 'PIP_CERT'):
        value = os.environ.get(key)
        if value and not Path(value).is_file():
            os.environ.pop(key, None)


def enrich_path():
    sanitize_tls_env()
    extras = [str(Path.home() / '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']
    extras.extend(str(Path(prefix) / 'bin') for prefix in conda_prefixes())
    existing = os.environ.get('PATH', '')
    os.environ['PATH'] = os.pathsep.join([*extras, existing])


def find_executable(name):
    found = shutil.which(name)
    if found:
        return found
    for candidate in (
        Path.home() / '.local/bin' / name,
        Path('/opt/homebrew/bin') / name,
        Path('/usr/local/bin') / name,
        *(Path(prefix) / 'bin' / name for prefix in conda_prefixes()),
    ):
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def executable(name):
    found = find_executable(name)
    if not found:
        raise RuntimeError(
            f'缺少 {name}。请先执行：conda create -n {CONDA_ENV} -c conda-forge python=3.12 ffmpeg yt-dlp -y'
        )
    return found


def launch_commands():
    return (
        f'conda run -n {CONDA_ENV} python tools/media_helper.py --ensure',
        f'conda create -n {CONDA_ENV} -c conda-forge python=3.12 ffmpeg yt-dlp -y',
    )


def health_payload():
    bins = {name: bool(find_executable(name)) for name in ('yt-dlp', 'ffmpeg', 'ffprobe')}
    return {
        'ok': True,
        'service': SERVICE,
        'version': 5,
        'transcriptOnly': True,
        'audioAnalysis': True,
        'audioAnalysisVersion': 2,
        'frames': True,
        'framesVersion': 2,
        'port': PORT,
        'bins': bins,
        'ready': all(bins.values()),
        # Boolean only: never echo the cookie path, browser name, or cookie contents.
        'cookiesConfigured': bool(os.environ.get('PAGELENS_COOKIES_FILE', '').strip() or os.environ.get('PAGELENS_COOKIES_FROM_BROWSER', '').strip()),
    }


def probe(port, timeout=1.5):
    request = urllib.request.Request(
        f'http://127.0.0.1:{int(port)}/health',
        headers={'Accept': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = json.loads(response.read().decode('utf-8'))
        return data.get('service') == SERVICE
    except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError, OSError):
        return False


def cookie_extract_failed(detail):
    text = str(detail or '').lower()
    return (
        ('could not copy' in text and 'cookie' in text)
        or ('could not find' in text and 'cookie' in text)
        or 'failed to load cookies' in text
        or 'cookie database' in text
        or 'does not look like a netscape format cookies file' in text
        or 'unsupported browser specified for cookies' in text
        or 'keychain' in text
        or 'safe storage' in text
        or ('decrypt' in text and 'cookie' in text)
        or 'dpapi' in text
    )


def run(job, args, env=None):
    sanitize_tls_env()
    with LOCK:
        if job['cancel'].is_set():
            raise RuntimeError('已取消')
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, env=env)
        job['process'] = proc
    try:
        out, err = proc.communicate(timeout=3600)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.communicate()
        raise RuntimeError('媒体下载或处理超时，请重试。')
    finally:
        with LOCK:
            job['process'] = None
    if job['cancel'].is_set():
        raise RuntimeError('已取消')
    if proc.returncode:
        # Classify diagnostics without exposing signed URLs or request headers.
        stderr = err.decode('utf-8', errors='replace')
        detail = stderr.lower()
        if '403' in detail and ('forbidden' in detail or 'http' in detail):
            error_class = 'http_403'
            reason = '下载音轨被站点拒绝（HTTP 403）。请更新 yt-dlp 及 yt-dlp-ejs，并确认 Node.js 或 Deno 可用。'
        elif 'sign in' in detail or 'login' in detail:
            error_class = 'login'
            reason = ('站点要求登录或人机验证，当前下载服务无法获取该视频。'
                      '如需携带本机登录态，可用环境变量重启服务：'
                      'PAGELENS_COOKIES_FROM_BROWSER=chrome conda run -n pagelens-media python tools/media_helper.py --restart'
                      '（或改用 PAGELENS_COOKIES_FILE=cookies.txt）。')
        elif cookie_extract_failed(detail):
            error_class = 'cookies'
            reason = '读取浏览器登录态（Cookies）失败。请确认终端有权访问浏览器钥匙串或 Cookie 数据库，或改用 PAGELENS_COOKIES_FILE=cookies.txt 后在本仓库根目录用 --restart 重启媒体服务。'
        elif 'page needs to be reloaded' in detail:
            error_class = 'reload'
            reason = 'YouTube 要求刷新页面校验，请更新 yt-dlp 及 yt-dlp-ejs 后重试；若已启用浏览器 Cookies，请确认运行的是本仓库最新媒体服务（--restart）。'
        elif 'javascript' in detail or 'challenge' in detail or 'ejs' in detail:
            error_class = 'js_challenge'
            reason = 'YouTube JavaScript 解析失败。请更新 yt-dlp[default]，并安装 Node.js 或 Deno。'
        elif 'certificate verify failed' in detail or 'sslerror' in detail or 'certificateverifyerror' in detail:
            error_class = 'tls'
            reason = '下载服务 HTTPS 证书校验失败（通常是本机代理或环境变量导致）。请重启本机媒体服务后重试。'
        elif 'unknown encoder' in detail and 'libwebp' in detail:
            error_class = 'libwebp'
            reason = 'ffmpeg 缺少 libwebp 编码器。'
        else:
            error_class = 'other'
            reason = '媒体提取失败：链接已失效或格式不受支持。请更新 yt-dlp 后重试。'
        event = {
            'event': 'media.command-error',
            'tool': Path(args[0]).name,
            'exit': proc.returncode,
            'errorClass': error_class,
        }
        if len(args) > 1 and '://' not in str(args[1]) and Path(args[1]).name == 'audio_analysis.py':
            reason = '说话人分析失败，同传会继续，音色可能不按说话人分开。'
            event['errorClass'] = 'analysis'
            tail = ' '.join(line.strip() for line in stderr.strip().splitlines()[-2:])
            event['detail'] = re.sub(r'https?://\S+|hf_[a-z0-9_-]+', '[redacted]', tail, flags=re.IGNORECASE)[-240:]
        log_event({**event, 'reason': reason})
        raise RuntimeError(reason)
    return out


def duration(job, path):
    data = json.loads(run(job, [executable('ffprobe'), '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', str(path)]))
    return float(data['format']['duration'])


def downloader_args():
    args = [executable('yt-dlp'), '--ignore-config', '--no-playlist',
            '--no-write-subs', '--no-write-auto-subs', '--no-warnings',
            '--socket-timeout', '15', '--retries', '2', '--fragment-retries', '2',
            '--file-access-retries', '3']
    # YouTube requires the EJS solver and an explicitly enabled JS runtime.
    # Use an installed runtime; never download executable scripts on demand.
    for runtime in ('deno', 'node'):
        binary = find_executable(runtime)
        if binary:
            args.extend(['--js-runtimes', f'{runtime}:{binary}'])
            break
    # Opt-in login state for sites that demand sign-in / bot verification.
    cookies_file = os.environ.get('PAGELENS_COOKIES_FILE', '').strip()
    cookies_browser = os.environ.get('PAGELENS_COOKIES_FROM_BROWSER', '').strip()
    if cookies_file:
        args.extend(['--cookies', cookies_file])
    elif cookies_browser:
        args.extend(['--cookies-from-browser', cookies_browser])
    return args


def expire_cache_item(item, now):
    if not item.is_dir() or item.name in CACHE_RESERVED_NAMES:
        return
    meta_file = item / 'meta.json'
    if meta_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding='utf-8'))
            cached_at = meta.get('cached_at', 0)
            if now - cached_at > CACHE_MAX_AGE_SECONDS:
                shutil.rmtree(item, ignore_errors=True)
        except Exception:
            shutil.rmtree(item, ignore_errors=True)
        return
    try:
        if now - item.stat().st_mtime > 3600:
            shutil.rmtree(item, ignore_errors=True)
    except Exception:
        pass


def clean_cache():
    if not CACHE_DIR.is_dir():
        return
    now = time.time()
    try:
        for item in CACHE_DIR.iterdir():
            expire_cache_item(item, now)
    except Exception:
        pass


def safe_cache_token(text, max_len=48):
    token = CACHE_LABEL_RE.sub('-', str(text or '')).strip('-._')
    token = re.sub(r'-{2,}', '-', token)
    return (token[:max_len] or 'media').strip('-._')


def cache_label(target):
    parsed = urlparse(target or '')
    host = (parsed.hostname or '').removeprefix('www.').lower()
    path = parsed.path or ''
    query = parse_qs(parsed.query)

    if host in ('youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'):
        vid = path.strip('/').split('/')[0] if host == 'youtu.be' else (query.get('v') or [''])[0]
        if not vid:
            match = re.search(r'/(?:shorts|live|embed|v)/([^/?#]+)', path)
            vid = match.group(1) if match else ''
        if vid:
            return f'youtube-{safe_cache_token(vid, 20)}'

    if host in ('x.com', 'twitter.com') or host.endswith('twimg.com'):
        match = re.search(r'/status/(\d+)', twitter_status_url(target) or target)
        if match:
            return f'x-{match.group(1)}'

    if host == 'bilibili.com' or host.endswith('.bilibili.com'):
        match = re.search(r'/video/(BV[\w]+|av\d+)', path, re.I)
        if match:
            return f'bilibili-{safe_cache_token(match.group(1), 20)}'

    slug = path.rstrip('/').rsplit('/', 1)[-1] or 'page'
    slug = slug.rsplit('.', 1)[0]
    host_short = host.split('.')[0] if host else 'media'
    return safe_cache_token(f'{host_short}-{slug}', 48)


def cache_entry_name(target):
    digest = hashlib.sha256(f'{target}_{PART_SECONDS}'.encode('utf-8')).hexdigest()[:8]
    return f'{cache_label(target)}-p{PART_SECONDS}-{digest}'


def cache_entry_dir(target):
    return CACHE_DIR / cache_entry_name(target)


TRAILING_CONNECTORS = {
    'from', 'in', 'the', 'of', 'to', 'and', 'or', 'that', 'with', 'for', 'at', 'on', 'a', 'an',
    'is', 'are', 'was', 'were', 'by', 'as', 'be', 'but', 'so', 'if', 'when', 'into', 'about',
    'uh', 'um', 'finest', 'my', 'your', 'their', 'our', 'its', 'this', 'these', 'those'
}


SUBTITLE_DIRECTION = re.compile(
    r'^(?:(?:soft(?:ly)?|loud(?:ly)?|audience|everyone|all|man|woman|轻轻|轻声|观众)\s*)?'
    r'(?:laugh(?:s|ing|ter)?|chuckl(?:e|es|ing)|giggl(?:e|es|ing)|smil(?:e|es|ing)|sigh(?:s|ing)?|'
    r'gasp(?:s|ing)?|cough(?:s|ing)?|clears? throat|breath(?:ing|s)?|applause|clapping|music|silence|'
    r'laughter and applause|微笑|叹气|叹息|笑声|笑|轻笑|大笑|苦笑|掌声|鼓掌|音乐|背景音乐|喘气|呼吸|咳嗽|清嗓|沉默|静音)[.!。！…]*$', re.I)


SUBTITLE_CREDIT = re.compile(r"(?:翻译人员|校对人员|译者|审校|校对|Translator|Reviewer)\s*[:：]\s*(?:[A-Za-z][\w.'-]*(?:[ \t]+(?!Translator|Reviewer)[A-Z][\w.'-]*)?|[\u4e00-\u9fff·]{2,6})")


def strip_subtitle_directions(text):
    def replace(match):
        label = next(g for g in match.groups() if g is not None).strip()
        return ' ' if SUBTITLE_DIRECTION.fullmatch(label) else match.group(0)
    # Subtitle-team credits (common on TED tracks) are not speech.
    text = SUBTITLE_CREDIT.sub(' ', str(text or ''))
    text = re.sub(r'\[([^\[\]]*)\]|\(([^()]*)\)|（([^（）]*)）|【([^【】]*)】', replace, str(text or ''))
    return re.sub(r'[ \t]{2,}', ' ', text).strip(' \t\r\n>♪♫')


def parse_json3_cues(data):
    words = []
    prev_lines, prev_end = [], None
    for ev in data.get('events', []):
        t_start = ev.get('tStartMs', 0)
        dur = ev.get('dDurationMs', 0)
        segs = ev.get('segs', [])
        if not segs:
            continue
        if len(segs) == 1:
            # Line-level tracks (human or auto-translated) redraw the whole
            # rolling window per event; keep only lines not already shown.
            lines = [l.strip() for l in segs[0].get('utf8', '').split('\n') if l.strip()]
            if not lines:
                continue
            rolling = prev_end is not None and t_start - prev_end < 50
            fresh = list(lines)
            while rolling and fresh and len(fresh[0]) >= 4 and fresh[0] in prev_lines:
                fresh.pop(0)
            prev_lines, prev_end = lines, t_start + dur
            if fresh:
                words.append({'text': ' '.join(fresh), 'start_ms': t_start, 'end_ms': t_start + max(dur, 200)})
            continue
        prev_lines, prev_end = [], t_start + dur
        for seg in segs:
            text = seg.get('utf8', '')
            if not text or text == '\n':
                continue
            offset = seg.get('tOffsetMs', 0)
            word_start = t_start + offset
            words.append({
                'text': text,
                'start_ms': word_start,
                'end_ms': word_start + seg.get('dDurationMs', max(200, dur // max(1, len(segs))))
            })
    if not words:
        return []
    words.sort(key=lambda x: x['start_ms'])

    import re
    clean_words = [{**w, 'text': strip_subtitle_directions(w['text'])} for w in words]
    clean_words = [w for w in clean_words if w['text']]

    def join_words(w_list):
        res = ''
        cjk = re.compile(r'[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]')
        for w in w_list:
            if not res or w.startswith(' ') or res.endswith(' '):
                res += w
            elif cjk.match(w[0]) or cjk.match(res[-1]):
                res += w
            elif re.match(r'^[.,!?;:\'"]', w):
                res += w
            else:
                res += ' ' + w
        return res.strip()

    cues = []
    curr_words = []
    curr_start = 0

    for i, w in enumerate(clean_words):
        if not curr_words:
            curr_start = w['start_ms']
        curr_words.append(w['text'])
        clean_text = strip_subtitle_directions(join_words(curr_words))

        next_gap = 0
        if i + 1 < len(clean_words):
            next_gap = clean_words[i + 1]['start_ms'] - w['end_ms']

        last_word = re.sub(r'[^a-zA-Z]', '', clean_text.split()[-1].lower()) if clean_text.split() else ''
        is_connector = last_word in TRAILING_CONNECTORS
        has_terminal = bool(re.search(r'[.?!。？！…]["”’」』)）]*\s*$', clean_text))
        is_long_pause = next_gap > 1100 and not is_connector
        # Human/CJK tracks carry a whole caption line per segment, so a segment
        # count alone can merge a minute of speech into one cue.
        span_ms = w['end_ms'] - curr_start
        is_max_len = (len(curr_words) >= 14 or span_ms >= 10000) and not is_connector or span_ms >= 15000
        is_last = (i == len(clean_words) - 1)
        too_short = len(curr_words) < 4 and not has_terminal and not is_last and span_ms < 10000

        if (has_terminal or is_long_pause or is_max_len or is_last) and not too_short and clean_text:
            end_ms = clean_words[i + 1]['start_ms'] if i + 1 < len(clean_words) else w['end_ms']
            if end_ms - curr_start < 1000:
                end_ms = curr_start + 1000
            start_s = round(curr_start / 1000.0, 3)
            end_s = round(end_ms / 1000.0, 3)
            # A lone punctuation token ("。") is not a line; models return an
            # empty translation for it, which fails validation for the batch.
            if cues and not re.search(r'\w', clean_text):
                cues[-1]['src'] = join_words([cues[-1]['src'], clean_text])
                cues[-1]['end'] = max(cues[-1]['end'], end_s)
                curr_words = []
                continue
            cues.append({
                'id': f'sub:{len(cues)}',
                'start': start_s,
                'end': end_s,
                'src': clean_text,
                'speaker': None,
                'overlap': False,
                'timingQuality': 'segment'
            })
            curr_words = []
    return cues


def parse_vtt_srt_cues(text):
    cues = []
    pattern = re.compile(r'(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{3})')
    blocks = re.split(r'\n\s*\n', text.strip())
    prev_lines, prev_end = [], None
    for block in blocks:
        lines = [l.strip() for l in block.splitlines() if l.strip()]
        for idx, line in enumerate(lines):
            m = pattern.search(line)
            if m:
                h1, m1, s1, ms1, h2, m2, s2, ms2 = m.groups()
                start = (int(h1 or 0) * 3600 + int(m1) * 60 + int(s1)) + int(ms1) / 1000.0
                end = (int(h2 or 0) * 3600 + int(m2) * 60 + int(s2)) + int(ms2) / 1000.0
                text_lines = [re.sub(r'<[^>]+>', '', l).strip() for l in lines[idx + 1:]]
                text_lines = [l for l in text_lines if l]
                # YouTube rolling captions repeat the previous line and insert
                # ~10 ms flash cues; keep only the newly added text.
                if end - start < 0.05:
                    break
                rolling = prev_end is not None and start - prev_end < 0.05
                fresh = list(text_lines)
                while rolling and fresh and fresh[0] in prev_lines:
                    fresh.pop(0)
                prev_lines, prev_end = text_lines, end
                if not fresh:
                    if cues and rolling:
                        cues[-1]['end'] = round(end, 3)
                    break
                content = strip_subtitle_directions(' '.join(fresh))
                if content and cues and not re.search(r'\w', content):
                    cues[-1]['src'] += content
                    cues[-1]['end'] = round(max(cues[-1]['end'], end), 3)
                    break
                if content and end > start:
                    cues.append({
                        'id': f'sub:{len(cues)}',
                        'start': round(start, 3),
                        'end': round(end, 3),
                        'src': content,
                        'speaker': None,
                        'overlap': False,
                        'timingQuality': 'segment'
                    })
                break
    return cues


SUPPORTED_SUBTITLE_EXTS = ('json3', 'vtt', 'srt')


def has_supported_sub_track(tracks):
    return isinstance(tracks, list) and any(
        isinstance(t, dict) and t.get('ext') in SUPPORTED_SUBTITLE_EXTS
        for t in tracks
    )


def pick_sub_track_entry(sub_dict):
    if not isinstance(sub_dict, dict):
        return None, None
    # 1. Exact match preferred Chinese variants and English
    for key in ('zh-Hans', 'zh-CN', 'zh', 'zh-Hant', 'zh-TW', 'en', 'en-US', 'en-GB'):
        val = sub_dict.get(key)
        if has_supported_sub_track(val):
            return key, val
    # 2. Prefix match Chinese variants (e.g. zh-*)
    for key, val in sub_dict.items():
        if key != 'live_chat' and key.startswith('zh') and has_supported_sub_track(val):
            return key, val
    # 3. Prefix match English variants (e.g. en-* such as en-j3PyPqV-e1s)
    for key, val in sub_dict.items():
        if key != 'live_chat' and key.startswith('en') and has_supported_sub_track(val):
            return key, val
    # 4. Any available language with a supported caption format (skip non-caption feeds like live_chat)
    for key, val in sub_dict.items():
        if key != 'live_chat' and has_supported_sub_track(val):
            return key, val
    return None, None


def pick_sub_track_list(sub_dict):
    _, tracks = pick_sub_track_entry(sub_dict)
    return tracks


def original_auto_caption_keys(auto, original):
    if not isinstance(auto, dict) or not auto:
        return []
    candidates = []

    def add(key):
        if key and key != 'live_chat' and key not in candidates and has_supported_sub_track(auto.get(key)):
            candidates.append(key)

    lang = str(original or '').strip()
    if lang:
        base = re.split(r'[-_]', lang, maxsplit=1)[0]
        add(f'{lang}-orig')
        if base and base != lang:
            add(f'{base}-orig')
        if base:
            base_low = base.lower()
            for key in auto:
                if key.endswith('-orig') and re.split(r'[-_]', key, maxsplit=1)[0].lower() == base_low:
                    add(key)
        add(lang)
        if base and base != lang:
            add(base)
    else:
        for key in ('zh-Hans-orig', 'zh-CN-orig', 'zh-orig', 'zh-Hant-orig', 'zh-TW-orig', 'en-orig', 'en-US-orig', 'en-GB-orig'):
            add(key)
        for prefix in ('zh', 'en', ''):
            for key in auto:
                if key.endswith('-orig') and (not prefix or key.startswith(prefix)):
                    add(key)
    return candidates


def fetch_subtitles(job, target, info, root):
    human_lang, human_tracks = pick_sub_track_entry(info.get('subtitles'))
    if human_tracks:
        cues = fetch_track(job, target, human_tracks, human_lang, root)
        if cues or job['cancel'].is_set():
            return cues

    # For automatic captions, YouTube throttles auto-translated tracks (HTTP 429)
    # far more aggressively than the original spoken-language (-orig) track, and
    # info['language'] often carries a region tag (e.g. 'en-US' -> 'en-orig').
    auto = info.get('automatic_captions') or {}
    if not isinstance(auto, dict) or not auto:
        return []

    attempts = []
    seen = set()

    def queue(key):
        if key and key not in seen and has_supported_sub_track(auto.get(key)):
            seen.add(key)
            attempts.append((key, auto[key]))

    orig_keys = original_auto_caption_keys(auto, info.get('language'))
    for key in orig_keys[:2]:
        queue(key)
    auto_lang, _ = pick_sub_track_entry(auto)
    queue(auto_lang)

    for language, tracks in attempts[:3]:
        if job['cancel'].is_set():
            return []
        cues = fetch_track(job, target, tracks, language, root)
        if cues or job['cancel'].is_set():
            return cues
    return []


def fetch_track(job, target, tracks, language, root):
    supported = [t for t in tracks if t.get('ext') in ('json3', 'vtt', 'srt') and t.get('url')]
    supported.sort(key=lambda t: ('json3', 'vtt', 'srt').index(t['ext']))
    for track in supported[:3]:
        if job['cancel'].is_set():
            return []
        try:
            req = urllib.request.Request(track['url'], headers={'User-Agent': 'Mozilla/5.0'})
            with urllib.request.urlopen(req, timeout=15) as response:
                body = response.read().decode('utf-8')
            cues = parse_json3_cues(json.loads(body)) if track['ext'] == 'json3' else parse_vtt_srt_cues(body)
            if cues:
                return cues
        except Exception:
            continue
    if job['cancel'].is_set() or not language:
        return []
    try:
        base = [arg for arg in downloader_args() if arg not in ('--no-write-subs', '--no-write-auto-subs')]
        run(job, base + ['--skip-download', '--write-auto-subs', '--write-subs',
                         '--sub-langs', '^' + re.escape(language) + '$', '--sub-format', 'json3/vtt/srt/best',
                         '-o', str(root / 'sub.%(ext)s'), '--', target])
        for candidate in list(root.glob('sub.*.json3')) + list(root.glob('sub.*.vtt')) + list(root.glob('sub.*.srt')):
            try:
                body = candidate.read_text(encoding='utf-8', errors='replace')
                cues = parse_json3_cues(json.loads(body)) if candidate.suffix == '.json3' else parse_vtt_srt_cues(body)
                if cues:
                    return cues
            except Exception:
                continue
    except Exception:
        pass
    return []


TWIMG_VIDEO_ONLY = re.compile(r'video\.twimg\.com/.*/vid/(?:avc1|hev1|hvc1|vp9|av01)/', re.I)
TWIMG_STATUS_ID = re.compile(r'video\.twimg\.com/(?:amplify_video|ext_tw_video|tweet_video)/(\d+)', re.I)
PAGE_ONLY_HOSTS = {
    'youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be',
    'bilibili.com',
}


def is_twimg_video_only(url):
    return bool(TWIMG_VIDEO_ONLY.search(url or ''))


def is_twimg_url(url):
    host = (urlparse(url or '').hostname or '').lower()
    return host == 'video.twimg.com' or host.endswith('.twimg.com')


def twitter_status_url(url):
    parsed = urlparse(url or '')
    host = (parsed.hostname or '').removeprefix('www.')
    if host in ('x.com', 'twitter.com'):
        match = re.search(r'/status/(\d+)', parsed.path or '')
        if match:
            return f'https://x.com/i/status/{match.group(1)}'
    match = TWIMG_STATUS_ID.search(url or '')
    return f'https://x.com/i/status/{match.group(1)}' if match else ''


def download_targets(url, media_url):
    page = url or ''
    media = media_url or ''
    host = (urlparse(page or media).hostname or '').removeprefix('www.')
    if host.endswith('.bilibili.com'):
        host = 'bilibili.com'
    if host in PAGE_ONLY_HOSTS and page:
        return [page]
    ordered = []

    def add(item):
        if item and item not in ordered:
            ordered.append(item)

    if is_twimg_url(media):
        add(media)
    if is_twimg_url(page):
        add(page)
    add(media)
    add(page)
    add(twitter_status_url(page) or twitter_status_url(media))
    return ordered


def resolve_download_target(url, media_url):
    targets = download_targets(url, media_url)
    return targets[0] if targets else (media_url or url or '')


def has_audio_stream(job, path):
    data = json.loads(run(job, [
        executable('ffprobe'), '-v', 'error', '-select_streams', 'a',
        '-show_entries', 'stream=index', '-of', 'json', str(path),
    ]))
    return bool(data.get('streams'))


def apply_extract_cache(job, target, root):
    target_cache_dir = cache_entry_dir(target)
    meta_file = target_cache_dir / 'meta.json'
    if not meta_file.is_file():
        return False
    try:
        meta = json.loads(meta_file.read_text(encoding='utf-8'))
        cached_parts = meta.get('parts', [])
        cached_duration = float(meta.get('duration', 0))
        cached_subtitles = meta.get('subtitles') if meta.get('subtitles_version') == SUBTITLE_VERSION else None
        if job.get('purpose') == 'transcript' and cached_subtitles and cached_duration > 0:
            job.update(status='ready', duration=cached_duration, subtitles=cached_subtitles, parts=[])
            return True
        if (
            cached_duration > 0
            and cached_parts
            and meta.get('part_seconds') == PART_SECONDS
            and all((target_cache_dir / f"part-{p['index']:05d}.wav").is_file() for p in cached_parts)
        ):
            if not cached_subtitles and meta.get('subtitles_checked_version') != SUBTITLE_VERSION:
                try:
                    info = json.loads(run(job, downloader_args() + ['--skip-download', '--dump-single-json', '--', target]))
                    healed_subs = fetch_subtitles(job, target, info, root)
                    if healed_subs:
                        cached_subtitles = healed_subs
                        meta['subtitles'] = healed_subs
                        meta['subtitles_version'] = SUBTITLE_VERSION
                    meta['subtitles_checked_version'] = SUBTITLE_VERSION
                    meta_file.write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
                except Exception:
                    pass
            for part in cached_parts:
                src_part = target_cache_dir / f"part-{part['index']:05d}.wav"
                dst_part = root / f"part-{part['index']:05d}.wav"
                try:
                    os.link(src_part, dst_part)
                except OSError:
                    shutil.copyfile(src_part, dst_part)
            job.update(status='ready', duration=cached_duration, parts=cached_parts, subtitles=cached_subtitles, subtitlesComplete=bool(cached_subtitles))
            log_event({'event': 'media.cache-hit', 'target': target, 'duration': cached_duration})
            return True
    except Exception:
        shutil.rmtree(target_cache_dir, ignore_errors=True)
    return False


def probe_media(job, target):
    info = json.loads(run(job, downloader_args() + ['--skip-download', '--dump-single-json', '--', target]))
    if info.get('is_live') or info.get('live_status') in ('is_live', 'is_upcoming', 'post_live'):
        raise RuntimeError('直播尚未形成完整媒体文件，暂时无法生成完整文稿。')
    if info.get('_type') in ('playlist', 'multi_video'):
        raise RuntimeError('请打开单个视频页面再提取完整文稿。')
    return info


def download_source_file(job, target, root):
    for leftover in root.glob('source.*'):
        leftover.unlink(missing_ok=True)
    run(job, downloader_args() + ['-f', 'bestaudio/best', '--no-part', '-o', str(root / 'source.%(ext)s'), '--', target])
    files = list(root.glob('source.*'))
    if len(files) != 1:
        raise RuntimeError('未找到完整音轨。')
    return files[0]


def extract(job, url, media_url):
    try:
        candidates = download_targets(url, media_url)
        if not candidates:
            raise RuntimeError('未找到可下载的媒体地址。')
        root = Path(job['dir'])
        for cached_target in candidates:
            if apply_extract_cache(job, cached_target, root):
                return

        job['status'] = 'extracting'
        info = None
        target = None
        last_error = None
        for candidate in candidates:
            if job['cancel'].is_set():
                return
            try:
                info = probe_media(job, candidate)
                target = candidate
                break
            except Exception as exc:
                last_error = exc
                if '直播' in str(exc) or '单个视频' in str(exc):
                    raise
                log_event({'event': 'media.target-fallback', 'stage': 'probe', 'reason': str(exc)})
        if not target:
            raise last_error or RuntimeError('媒体提取失败：链接已失效或格式不受支持。请更新 yt-dlp 后重试。')

        expected = float(info.get('duration') or 0)
        if expected > 0:
            job['duration'] = expected
        if job['cancel'].is_set():
            return

        subtitles = fetch_subtitles(job, target, info, root)
        if subtitles:
            job['subtitles'] = subtitles
            job['subtitlesComplete'] = True
            log_event({'event': 'media.subtitles-ready', 'target': target, 'count': len(subtitles)})
            if job.get('purpose') == 'transcript':
                job.update(status='ready', parts=[])
                return
        job['status'] = 'downloading'
        source = None
        download_error = None
        for candidate in [target, *[item for item in candidates if item != target]]:
            if job['cancel'].is_set():
                return
            try:
                source = download_source_file(job, candidate, root)
                if has_audio_stream(job, source):
                    target = candidate
                    break
                source.unlink(missing_ok=True)
                source = None
                download_error = RuntimeError('这条视频没有可用人声音轨，无法截取音色参考。')
            except Exception as exc:
                download_error = exc
                for leftover in root.glob('source.*'):
                    leftover.unlink(missing_ok=True)
                log_event({'event': 'media.target-fallback', 'stage': 'download', 'reason': str(exc)})
                source = None
        if source is None:
            raise download_error or RuntimeError('未找到完整音轨。')
        files = [source]
        actual = duration(job, files[0])
        if actual <= 0 or (expected and abs(actual - expected) > max(3, expected * .01)):
            raise RuntimeError('下载时长与完整视频不一致，已停止，未保存为完整文稿。')
        job['status'] = 'splitting'
        run(job, [executable('ffmpeg'), '-nostdin', '-v', 'error', '-threads', '1', '-i', str(files[0]), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'segment', '-segment_time', str(PART_SECONDS), '-reset_timestamps', '1', str(root / 'part-%05d.wav')])
        parts, offset = [], 0
        for path in sorted(root.glob('part-*.wav')):
            length = duration(job, path)
            parts.append({'index': len(parts), 'start': offset, 'duration': length})
            offset += length
        if not parts or abs(offset - actual) > max(1, actual * .001):
            raise RuntimeError('音轨分段不完整，已停止。')
        files[0].unlink()

        # Save to persistent cache
        try:
            target_cache_dir = cache_entry_dir(target)
            target_cache_dir.mkdir(parents=True, exist_ok=True)
            for path in root.glob('part-*.wav'):
                shutil.copyfile(path, target_cache_dir / path.name)
            meta = {
                'url': url,
                'media_url': media_url,
                'target': target,
                'label': cache_label(target),
                'duration': actual,
                'parts': parts,
                'part_seconds': PART_SECONDS,
                'cached_at': time.time(),
                'subtitles': subtitles,
                'subtitles_version': SUBTITLE_VERSION,
                'subtitles_checked_version': SUBTITLE_VERSION,
            }
            (target_cache_dir / 'source.txt').write_text(f'{target}\n', encoding='utf-8')
            (target_cache_dir / 'meta.json').write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
        except Exception:
            pass

        job.update(status='ready', duration=actual, parts=parts, subtitles=subtitles)
    except Exception as exc:
        job.update(status='error', error=str(exc))
        if not job['cancel'].is_set():
            log_event('media.job-error', jobId=job.get('id'), error=sanitize_event_error(exc))
    finally:
        if job['cancel'].is_set():
            shutil.rmtree(job['dir'], ignore_errors=True)


FRAME_PURPOSES = ('frames',)
AUDIO_PURPOSES = ('audio', 'transcript')
MAX_ACTIVE_JOBS = 2
FRAME_MAX_COUNT = 36
FRAME_DEFAULT_WIDTH = 1280
FRAME_MIN_WIDTH = 320
FRAME_MAX_WIDTH = 1920
FRAME_DEFAULT_QUALITY = 82
FRAME_MIN_QUALITY = 40
FRAME_MAX_QUALITY = 95
FRAME_MAX_HEIGHT = 1080
FRAME_DIRECT_FAIL_LIMIT = 3
FRAME_DOWNLOAD_FORMAT = 'bv*[height<=720]/b[height<=720]/best'
FRAME_MIME = {'webp': 'image/webp', 'jpg': 'image/jpeg'}
# ffmpeg argv must never carry session material. yt-dlp keeps cookies itself.
SENSITIVE_HEADER_NAMES = frozenset({'cookie', 'set-cookie', 'authorization'})
SAFE_FFMPEG_HEADERS = {'user-agent': 'User-Agent', 'referer': 'Referer'}


def active_job_count(purposes):
    wanted = set(purposes)
    return sum(
        job.get('status') not in ('ready', 'error') and job.get('purpose', 'audio') in wanted
        for job in JOBS.values()
    )


def clamp_frame_int(value, default, lo, hi):
    if value is None:
        return default
    if isinstance(value, bool):
        raise ValueError('invalid number')
    if isinstance(value, str):
        text = value.strip()
        if not re.fullmatch(r'[+-]?\d+', text):
            raise ValueError('invalid number')
        value = int(text)
    elif isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            raise ValueError('invalid number')
        value = int(value)
    if not isinstance(value, int):
        raise ValueError('invalid number')
    return max(lo, min(hi, value))


def normalize_frame_format(value):
    if value is None or value == '':
        return 'webp'
    if not isinstance(value, str):
        raise ValueError('invalid format')
    fmt = value.strip().lower()
    if fmt not in ('webp', 'jpeg'):
        raise ValueError('invalid format')
    return fmt


def frame_extension(fmt):
    return 'jpg' if fmt == 'jpeg' else 'webp'


def normalize_frame_timestamps(value, *, dedupe=True):
    """Coerce a 1..36 list of finite seconds. Dedup by millisecond, keep first-seen order.

    dedupe=False keeps every valid entry so each timestamp can pair with its own window.
    """
    if isinstance(value, (str, bytes)) or not isinstance(value, (list, tuple)):
        raise ValueError('invalid timestamps')
    if not 1 <= len(value) <= FRAME_MAX_COUNT:
        raise ValueError('invalid timestamps')
    seen = set()
    ordered = []
    for item in value:
        if isinstance(item, bool) or isinstance(item, (bytes, bytearray, list, dict)):
            raise ValueError('invalid timestamps')
        if not isinstance(item, (int, float, str)):
            raise ValueError('invalid timestamps')
        try:
            number = float(item)
        except (TypeError, ValueError):
            raise ValueError('invalid timestamps')
        if not math.isfinite(number) or number < 0:
            raise ValueError('invalid timestamps')
        if dedupe:
            key = round(number, 3)
            if key in seen:
                continue
            seen.add(key)
        ordered.append(float(number))
    if not ordered:
        raise ValueError('invalid timestamps')
    return ordered


def frame_encode_options(data):
    width = clamp_frame_int(data.get('width') if 'width' in data else None, FRAME_DEFAULT_WIDTH, FRAME_MIN_WIDTH, FRAME_MAX_WIDTH)
    quality = clamp_frame_int(data.get('quality') if 'quality' in data else None, FRAME_DEFAULT_QUALITY, FRAME_MIN_QUALITY, FRAME_MAX_QUALITY)
    fmt = normalize_frame_format(data.get('format') if 'format' in data else None)
    return width, quality, fmt


def parse_frame_request(data):
    timestamps = normalize_frame_timestamps(data.get('timestamps'))
    width, quality, fmt = frame_encode_options(data)
    return timestamps, width, quality, fmt


def clamp_frame_timestamp(timestamp, duration):
    moment = max(0.0, float(timestamp))
    if duration and duration > 0:
        moment = min(moment, max(0.0, float(duration) - 0.1))
    return moment


def jpeg_qscale(quality):
    """Map quality 40..95 onto ffmpeg mjpeg qscale 31..2 (lower is better)."""
    quality = max(FRAME_MIN_QUALITY, min(FRAME_MAX_QUALITY, int(quality)))
    return int(round(31 - (quality - FRAME_MIN_QUALITY) * 29 / (FRAME_MAX_QUALITY - FRAME_MIN_QUALITY)))


def safe_ffmpeg_header_blob(headers):
    """Keep User-Agent and Referer only. Cookie and Authorization never reach argv."""
    if not isinstance(headers, dict):
        return None
    lines = []
    for key, value in headers.items():
        canon = SAFE_FFMPEG_HEADERS.get(str(key).strip().lower())
        if not canon or value is None:
            continue
        text = re.sub(r'[\r\n\x00]+', ' ', str(value)).strip()
        if not text or re.search(r'(?i)\b(?:set-)?cookie\b|\bauthorization\b', text):
            continue
        lines.append(f'{canon}: {text}')
    if not lines:
        return None
    return '\r\n'.join(lines) + '\r\n'


_WEBP_ENCODER_CACHE = {}


def ffmpeg_bin():
    return find_executable('ffmpeg') or 'ffmpeg'


def ffmpeg_has_webp_encoder():
    binary = ffmpeg_bin()
    if binary in _WEBP_ENCODER_CACHE:
        return _WEBP_ENCODER_CACHE[binary]
    try:
        proc = subprocess.run([binary, '-hide_banner', '-encoders'], check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
        supported = proc.returncode == 0 and b'libwebp' in (proc.stdout or b'')
    except Exception:
        supported = False
    _WEBP_ENCODER_CACHE[binary] = supported
    return supported


def is_blank_image_file(path):
    """Return True when a real decoded image is effectively solid black or solid white."""
    binary = find_executable('ffmpeg')
    if not binary:
        return False
    try:
        proc = subprocess.run(
            [binary, '-nostdin', '-v', 'error', '-threads', '1', '-i', str(path), '-frames:v', '1', '-vf', 'scale=32:18,format=gray', '-f', 'rawvideo', 'pipe:1'],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
        )
        raw = proc.stdout or b''
        if proc.returncode != 0 or len(raw) < 16:
            return False
        total = len(raw)
        mean = sum(raw) / total
        variance = sum((px - mean) ** 2 for px in raw) / total
        std = math.sqrt(variance)
        dark_ratio = sum(1 for px in raw if px <= 16) / total
        bright_ratio = sum(1 for px in raw if px >= 240) / total
        return std < 8.0 and (dark_ratio > 0.88 or bright_ratio > 0.88)
    except Exception:
        return False


STRUCTURED_VISUAL_NEEDS = frozenset({'code', 'slide', 'chart', 'diagram', 'terminal', 'ui'})


def _finite_float(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return number


def _clamp_sample_time(value, duration_sec):
    moment = _finite_float(value)
    if moment is None:
        moment = 0.0
    moment = max(0.0, moment)
    duration = _finite_float(duration_sec)
    if duration is not None and duration > 0:
        moment = min(moment, max(0.0, duration - 0.1))
    return moment


def settle_sample_times(target_sec, win_start, win_end, visual_need, duration_sec, *, exact=False):
    """At most four post-cue timestamps inside the window, biased after the spoken cue.

    exact=True returns the clamped target once and does not shift +0.4s..+3s.
    """
    if exact:
        return [round(_clamp_sample_time(target_sec, duration_sec), 3)]
    target = _finite_float(target_sec)
    if target is None:
        target = 0.0
    lo = _finite_float(win_start)
    hi = _finite_float(win_end)
    if lo is None:
        lo = target - 2.0
    if hi is None:
        hi = target + 6.0
    if hi < lo:
        lo, hi = hi, lo
    need = str(visual_need or '').strip().lower()
    post_lo = max(target + 0.4, lo)
    if need in STRUCTURED_VISUAL_NEEDS:
        post_hi = hi
    else:
        post_hi = min(hi, max(post_lo, target + 3.0))
    if post_hi < post_lo:
        post_hi = post_lo
    post_lo = _clamp_sample_time(post_lo, duration_sec)
    post_hi = _clamp_sample_time(max(post_lo, post_hi), duration_sec)
    span = max(0.0, post_hi - post_lo)
    raw = (
        post_lo,
        post_lo + span * 0.45,
        post_lo + span * 0.75,
        post_hi,
    )
    seen = set()
    times = []
    for value in raw:
        moment = round(_clamp_sample_time(value, duration_sec), 3)
        if moment in seen:
            continue
        seen.add(moment)
        times.append(moment)
        if len(times) >= 4:
            break
    if not times:
        times.append(round(_clamp_sample_time(target, duration_sec), 3))
    return times


def _box_downsample(pixels, width, height, target_w, target_h):
    out = []
    for y in range(target_h):
        y0 = (y * height) // target_h
        y1 = max(y0 + 1, ((y + 1) * height) // target_h)
        for x in range(target_w):
            x0 = (x * width) // target_w
            x1 = max(x0 + 1, ((x + 1) * width) // target_w)
            total = 0.0
            count = 0
            for yy in range(y0, min(y1, height)):
                row = yy * width
                for xx in range(x0, min(x1, width)):
                    total += pixels[row + xx]
                    count += 1
            out.append((total / count) if count else 0.0)
    return out


def _sharp_size(width, height, max_side=64):
    if width <= max_side and height <= max_side:
        return width, height
    if width >= height:
        return max_side, max(3, int(math.floor((height * max_side) / width + 0.5)))
    return max(3, int(math.floor((width * max_side) / height + 0.5))), max_side


def _laplacian_stats(gray, width, height):
    if width < 3 or height < 3:
        return 0.0, 0.0
    sum_v = 0.0
    sum_sq = 0.0
    hot = 0
    count = 0
    for y in range(1, height - 1):
        row = y * width
        for x in range(1, width - 1):
            index = row + x
            value = gray[index - width] + gray[index - 1] - 4.0 * gray[index] + gray[index + 1] + gray[index + width]
            sum_v += value
            sum_sq += value * value
            if abs(value) > 24.0:
                hot += 1
            count += 1
    if not count:
        return 0.0, 0.0
    mean = sum_v / count
    variance = max(0.0, sum_sq / count - mean * mean)
    return variance, hot / count


def _structure_ratio(gray, width, height):
    tiles = 8
    hot = 0
    for ty in range(tiles):
        y0 = (ty * height) // tiles
        y1 = max(y0 + 1, ((ty + 1) * height) // tiles)
        for tx in range(tiles):
            x0 = (tx * width) // tiles
            x1 = max(x0 + 1, ((tx + 1) * width) // tiles)
            tile_w = x1 - x0
            tile_h = y1 - y0
            if tile_w < 3 or tile_h < 3:
                continue
            tile = []
            for yy in range(y0, y1):
                row = yy * width
                tile.extend(gray[row + x0:row + x1])
            variance, _edge = _laplacian_stats(tile, tile_w, tile_h)
            if variance >= 12.0:
                hot += 1
    return hot / float(tiles * tiles)


def _dhash_hex(pixels, width, height):
    small = _box_downsample(pixels, width, height, 9, 8)
    bits = 0
    for y in range(8):
        for x in range(8):
            left = small[y * 9 + x]
            right = small[y * 9 + x + 1]
            bits = (bits << 1) | (1 if left > right else 0)
    return f'{bits & ((1 << 64) - 1):016x}'


def _block_grid_3x3(pixels, width, height):
    means = _box_downsample(pixels, width, height, 3, 3)
    grid = []
    for value in means:
        level = int(max(0, min(255, round(value / 16.0) * 16)))
        grid.append(level)
    return grid


def score_gray_frame(raw, width, height):
    """Lightweight luma metrics for one grayscale buffer. Pure Python, no extra deps."""
    width = int(width or 0)
    height = int(height or 0)
    count = width * height
    pixels = list(raw[:count]) if raw is not None else []
    empty = {
        'lumaMean': 0.0,
        'darkRatio': 0.0,
        'brightRatio': 0.0,
        'sharpness': 0.0,
        'edgeDensity': 0.0,
        'structureRatio': 0.0,
        'isBlackOrBlank': True,
        'isBlurry': False,
        'dHash64': '0' * 16,
        'blockGrid': [0] * 9,
    }
    if width < 1 or height < 1 or len(pixels) < count:
        return empty
    total = float(sum(pixels))
    mean = total / count
    variance = sum((px - mean) ** 2 for px in pixels) / count
    std = math.sqrt(variance)
    dark_ratio = sum(1 for px in pixels if px <= 16) / count
    bright_ratio = sum(1 for px in pixels if px >= 240) / count
    sharp_w, sharp_h = _sharp_size(width, height)
    if sharp_w == width and sharp_h == height:
        gray = [float(px) for px in pixels]
    else:
        gray = _box_downsample(pixels, width, height, sharp_w, sharp_h)
    sharpness, edge_density = _laplacian_stats(gray, sharp_w, sharp_h)
    structure = _structure_ratio(gray, sharp_w, sharp_h)
    blank = std < 8.0 and (dark_ratio > 0.88 or bright_ratio > 0.88)
    return {
        'lumaMean': round(mean, 4),
        'darkRatio': round(dark_ratio, 4),
        'brightRatio': round(bright_ratio, 4),
        'sharpness': round(sharpness, 4),
        'edgeDensity': round(edge_density, 4),
        'structureRatio': round(structure, 4),
        'isBlackOrBlank': bool(blank),
        'isBlurry': bool((not blank) and sharpness < 12.0),
        'dHash64': _dhash_hex(pixels, width, height),
        'blockGrid': _block_grid_3x3(pixels, width, height),
    }


def score_image_file(path):
    """Decode a 64x64 gray preview with ffmpeg. Never raises; returns None when unavailable."""
    binary = find_executable('ffmpeg')
    if not binary:
        return None
    try:
        proc = subprocess.run(
            [binary, '-nostdin', '-v', 'error', '-threads', '1', '-i', str(path), '-frames:v', '1', '-vf', 'scale=64:64,format=gray', '-f', 'rawvideo', 'pipe:1'],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=5,
        )
    except Exception:
        return None
    raw = proc.stdout or b''
    if proc.returncode != 0 or len(raw) < 64 * 64:
        return None
    return score_gray_frame(raw[:64 * 64], 64, 64)


def _grid_diff_ratio(grid_a, grid_b, threshold=10.0):
    if not grid_a or not grid_b or len(grid_a) != len(grid_b):
        return 1.0
    different = sum(1 for left, right in zip(grid_a, grid_b) if abs(float(left) - float(right)) > threshold)
    return different / float(len(grid_a))


def pick_settled(candidates):
    """Sharpest non-blank settled frame. Later stable structure beats a sharp mid-fade."""
    usable = []
    for item in candidates or []:
        if not isinstance(item, dict):
            continue
        if item.get('ok') is False and not item.get('timestampSec') and item.get('timestampSec') != 0:
            continue
        if item.get('isBlackOrBlank') or item.get('blank'):
            continue
        if item.get('ok') is False and not item.get('sharpness') and not item.get('structureRatio'):
            continue
        usable.append(item)
    if not usable:
        return None
    ordered = sorted(usable, key=lambda item: float(item.get('timestampSec') if item.get('timestampSec') is not None else item.get('tSec') or 0))
    diffs = [1.0] * len(ordered)
    for index in range(1, len(ordered)):
        diffs[index] = _grid_diff_ratio(ordered[index - 1].get('blockGrid'), ordered[index].get('blockGrid'))
    stable = [False] * len(ordered)
    fade = [False] * len(ordered)
    for index in range(1, len(ordered)):
        limit = 0.03 if len(ordered[index].get('blockGrid') or []) >= 64 else 0.17
        if diffs[index] < limit:
            stable[index] = True
            stable[index - 1] = True
    for index in range(1, len(ordered) - 1):
        limit = 0.08 if len(ordered[index].get('blockGrid') or []) >= 64 else 0.22
        if diffs[index] >= limit and diffs[index + 1] >= limit and not stable[index]:
            fade[index] = True
    any_stable = any(stable)
    best = None
    best_key = None
    for index, item in enumerate(ordered):
        if fade[index] and any_stable:
            continue
        sharp = float(item.get('sharpness') or 0)
        structure = float(item.get('structureRatio') or 0)
        blurry = bool(item.get('isBlurry')) or (sharp < 12.0 and structure < 0.02)
        moment = float(item.get('timestampSec') if item.get('timestampSec') is not None else item.get('tSec') or 0)
        key = (
            0 if blurry else 1,
            0 if fade[index] else 1,
            1 if stable[index] else 0,
            round(structure, 6),
            round(sharp, 6),
            moment,
        )
        if best_key is None or key > best_key:
            best_key = key
            best = item
    return best


def normalize_frame_windows(value, timestamps):
    if value is None:
        return None
    if isinstance(value, (str, bytes)) or not isinstance(value, (list, tuple)):
        raise ValueError('invalid windows')
    if len(value) != len(timestamps):
        raise ValueError('invalid windows')
    windows = []
    for item, target in zip(value, timestamps):
        if not isinstance(item, dict):
            raise ValueError('invalid windows')
        start = item.get('windowStartSec', item.get('start'))
        end = item.get('windowEndSec', item.get('end'))
        if isinstance(start, bool) or isinstance(end, bool):
            raise ValueError('invalid windows')
        start_n = _finite_float(start) if start is not None else None
        end_n = _finite_float(end) if end is not None else None
        if start is not None and start_n is None:
            raise ValueError('invalid windows')
        if end is not None and end_n is None:
            raise ValueError('invalid windows')
        if start_n is not None and end_n is not None and start_n > end_n:
            raise ValueError('invalid windows')
        window_target = item.get('targetSec', target)
        if isinstance(window_target, bool):
            raise ValueError('invalid windows')
        target_n = _finite_float(window_target)
        if target_n is None:
            target_n = float(target)
        visual = item.get('visualNeed')
        label = item.get('label')
        normalized = {
            'targetSec': target_n,
            'windowStartSec': start_n,
            'windowEndSec': end_n,
        }
        if isinstance(visual, str) and visual.strip():
            normalized['visualNeed'] = visual.strip()
        if isinstance(label, str) and label.strip():
            normalized['label'] = label.strip()
        if item.get('exact') is True:
            normalized['exact'] = True
        windows.append(normalized)
    return windows


def dedupe_aligned_frame_slots(timestamps, windows):
    """Drop a later slot only when its millisecond, window, and exact identity already occurred.

    Identity is round(timestamp, 3) plus windowStartSec, windowEndSec, visualNeed, and exact.
    The same timestamp with a different window or exact flag is kept. Lengths stay equal.
    """
    if len(timestamps) != len(windows):
        raise ValueError('invalid windows')
    seen = set()
    kept_times = []
    kept_windows = []
    for timestamp, window in zip(timestamps, windows):
        identity = (
            round(float(timestamp), 3),
            round(float(window.get('targetSec', timestamp)), 3),
            window.get('windowStartSec'),
            window.get('windowEndSec'),
            window.get('visualNeed'),
            bool(window.get('exact')),
        )
        if identity in seen:
            continue
        seen.add(identity)
        kept_times.append(float(timestamp))
        kept_windows.append(window)
    if not kept_times:
        raise ValueError('invalid timestamps')
    return kept_times, kept_windows


def normalize_frame_discover(value):
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError('invalid discover')
    enabled = bool(value.get('enabled'))
    raw_peaks = value.get('maxPeaks', 8)
    if isinstance(raw_peaks, bool):
        raise ValueError('invalid discover')
    try:
        max_peaks = int(raw_peaks)
    except (TypeError, ValueError):
        raise ValueError('invalid discover')
    max_peaks = max(1, min(24, max_peaks))
    duration = _finite_float(value.get('durationSec'))
    return {'enabled': enabled, 'maxPeaks': max_peaks, 'durationSec': duration}


def discover_visual_peaks(source_path, duration_sec, max_peaks=8):
    """Best-effort low-res structure peaks. Empty on any failure; never raises."""
    try:
        duration = float(duration_sec or 0)
        peaks_wanted = max(1, min(24, int(max_peaks or 8)))
    except (TypeError, ValueError):
        return []
    if not math.isfinite(duration) or duration <= 1 or not source_path or not Path(source_path).is_file():
        return []
    binary = find_executable('ffmpeg')
    if not binary:
        return []
    probes = min(12, max(6, peaks_wanted * 2))
    deadline = time.monotonic() + 8.0
    scored = []
    for index in range(probes):
        if time.monotonic() > deadline:
            break
        moment = round(duration * (index + 1) / (probes + 1), 3)
        try:
            proc = subprocess.run(
                [binary, '-nostdin', '-v', 'error', '-ss', f'{moment:.3f}', '-i', str(source_path), '-frames:v', '1', '-vf', 'scale=96:54,format=gray', '-f', 'rawvideo', 'pipe:1'],
                check=False,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=2,
            )
        except Exception:
            continue
        raw = proc.stdout or b''
        if proc.returncode != 0 or len(raw) < 96 * 54:
            continue
        metrics = score_gray_frame(raw[:96 * 54], 96, 54)
        metrics['timestampSec'] = moment
        metrics['width'] = 96
        metrics['height'] = 54
        scored.append(metrics)
    found = []
    for index in range(1, len(scored) - 1):
        cur = scored[index]
        prev = scored[index - 1]
        nxt = scored[index + 1]
        if cur.get('isBlackOrBlank') or cur.get('structureRatio', 0) < 0.08:
            continue
        if cur['structureRatio'] < prev.get('structureRatio', 0) or cur['structureRatio'] < nxt.get('structureRatio', 0):
            continue
        if _grid_diff_ratio(prev.get('blockGrid'), cur.get('blockGrid')) < 0.22 and _grid_diff_ratio(cur.get('blockGrid'), nxt.get('blockGrid')) < 0.22:
            continue
        found.append({
            'timestampSec': cur['timestampSec'],
            'score': round(float(cur.get('structureRatio') or 0), 4),
            'width': 96,
            'height': 54,
            'sharpness': cur.get('sharpness'),
            'structureRatio': cur.get('structureRatio'),
            'dHash64': cur.get('dHash64'),
            'blockGrid': cur.get('blockGrid'),
        })
    found.sort(key=lambda item: item.get('score') or 0, reverse=True)
    deduped = []
    for item in found:
        if any(abs(item['timestampSec'] - kept['timestampSec']) < 8 for kept in deduped):
            continue
        deduped.append(item)
        if len(deduped) >= peaks_wanted:
            break
    return deduped


def _attach_discovered(job, source_path, duration_sec):
    spec = job.get('frameDiscover')
    if not isinstance(spec, dict) or not spec.get('enabled'):
        return
    try:
        peaks = discover_visual_peaks(source_path, spec.get('durationSec') or duration_sec, spec.get('maxPeaks') or 8)
    except Exception:
        peaks = []
    job['discovered'] = peaks if isinstance(peaks, list) else []


def _metric_fields(score, requested, actual):
    if not isinstance(score, dict):
        return {'timestampSec': round(float(actual), 3), 'settledOffsetSec': round(float(actual) - float(requested), 3)}
    return {
        'timestampSec': round(float(actual), 3),
        'settledOffsetSec': round(float(actual) - float(requested), 3),
        'lumaMean': score.get('lumaMean'),
        'darkRatio': score.get('darkRatio'),
        'brightRatio': score.get('brightRatio'),
        'sharpness': score.get('sharpness'),
        'edgeDensity': score.get('edgeDensity'),
        'structureRatio': score.get('structureRatio'),
        'isBlackOrBlank': bool(score.get('isBlackOrBlank')),
        'isBlurry': bool(score.get('isBlurry')),
        'dHash64': score.get('dHash64'),
        'blockGrid': score.get('blockGrid'),
    }


def build_settled_frame_ffmpeg_args(src, out_path, timestamp, width, quality, fmt):
    """Fast input seek, then a short output seek so the decoded frame is the requested sample."""
    fmt = normalize_frame_format(fmt)
    width = clamp_frame_int(width, FRAME_DEFAULT_WIDTH, FRAME_MIN_WIDTH, FRAME_MAX_WIDTH)
    quality = clamp_frame_int(quality, FRAME_DEFAULT_QUALITY, FRAME_MIN_QUALITY, FRAME_MAX_QUALITY)
    moment = max(0.0, float(timestamp))
    coarse = max(0.0, moment - 0.5)
    fine = max(0.0, moment - coarse)
    args = [
        ffmpeg_bin(), '-nostdin', '-y', '-v', 'error',
        '-ss', f'{coarse:.3f}',
        '-i', str(src),
        '-ss', f'{fine:.3f}',
        '-frames:v', '1',
        '-vf', f"scale='min({width},iw)':-2",
    ]
    if fmt == 'jpeg':
        args.extend(['-q:v', str(jpeg_qscale(quality))])
    else:
        args.extend(['-c:v', 'libwebp', '-quality', str(quality)])
    args.append(str(out_path))
    return args


def build_frame_ffmpeg_args(src, out_path, timestamp, width, quality, fmt, headers=None):
    """Input-side seek. -ss is always before -i. No Cookie / Authorization header is emitted."""
    fmt = normalize_frame_format(fmt)
    width = clamp_frame_int(width, FRAME_DEFAULT_WIDTH, FRAME_MIN_WIDTH, FRAME_MAX_WIDTH)
    quality = clamp_frame_int(quality, FRAME_DEFAULT_QUALITY, FRAME_MIN_QUALITY, FRAME_MAX_QUALITY)
    args = [ffmpeg_bin(), '-nostdin', '-y', '-v', 'error']
    blob = safe_ffmpeg_header_blob(headers)
    if blob:
        args.extend(['-headers', blob])
    args.extend([
        '-ss', f'{float(timestamp):.3f}',
        '-i', str(src),
        '-frames:v', '1',
        '-vf', f"scale='min({width},iw)':-2",
    ])
    if fmt == 'jpeg':
        args.extend(['-q:v', str(jpeg_qscale(quality))])
    else:
        args.extend(['-c:v', 'libwebp', '-quality', str(quality)])
    args.append(str(out_path))
    return args


def _is_manifest_format(fmt, url):
    protocol = str(fmt.get('protocol') or '').lower()
    ext = str(fmt.get('ext') or '').lower()
    if ext in ('m3u8', 'mpd') or 'm3u8' in protocol or 'dash' in protocol:
        return True
    path = urlparse(url).path.lower()
    return path.endswith('.m3u8') or path.endswith('.mpd')


def is_direct_http_media(url):
    if not isinstance(url, str) or not url:
        return False
    parsed = urlparse(url)
    if parsed.scheme not in ('http', 'https'):
        return False
    path = parsed.path.lower()
    return not path.endswith('.m3u8') and not path.endswith('.mpd')


def select_video_stream_url(info, max_height=FRAME_MAX_HEIGHT):
    """Best progressive http(s) mp4/webm <= max_height. Manifests lose. Else info['url']."""
    if not isinstance(info, dict):
        return None
    best_url = None
    best_key = None
    for fmt in info.get('formats') or []:
        if not isinstance(fmt, dict):
            continue
        url = fmt.get('url') or ''
        if not is_direct_http_media(url) or _is_manifest_format(fmt, url):
            continue
        ext = str(fmt.get('ext') or '').lower()
        if ext not in ('mp4', 'webm'):
            continue
        vcodec = fmt.get('vcodec')
        if vcodec in (None, '', 'none'):
            continue
        try:
            height = int(fmt.get('height') or 0)
        except (TypeError, ValueError):
            height = 0
        if height > max_height:
            continue
        try:
            tbr = float(fmt.get('tbr') or fmt.get('vbr') or 0)
        except (TypeError, ValueError):
            tbr = 0.0
        if not math.isfinite(tbr) or tbr < 0:
            tbr = 0.0
        key = (height, tbr, 1 if ext == 'mp4' else 0)
        if best_key is None or key > best_key:
            best_key = key
            best_url = url
    if best_url:
        return best_url
    fallback = info.get('url')
    return fallback if isinstance(fallback, str) and fallback else None


def headers_for_stream(info, stream_url):
    chosen = None
    if isinstance(info, dict):
        for fmt in info.get('formats') or []:
            if isinstance(fmt, dict) and fmt.get('url') == stream_url and isinstance(fmt.get('http_headers'), dict):
                chosen = fmt.get('http_headers')
                break
        if chosen is None and isinstance(info.get('http_headers'), dict):
            chosen = info.get('http_headers')
    return dict(chosen or {})


def headers_need_secrets(headers):
    if not isinstance(headers, dict):
        return False
    return any(str(key).strip().lower() in SENSITIVE_HEADER_NAMES for key in headers)


def parse_jpeg_size(data):
    if len(data) < 4 or data[:2] != b'\xff\xd8':
        return None
    standalone = {0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD8, 0xD9}
    sof = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
    index = 2
    while index + 1 < len(data):
        if data[index] != 0xFF:
            return None
        while index < len(data) and data[index] == 0xFF:
            index += 1
        if index >= len(data):
            return None
        marker = data[index]
        index += 1
        if marker in standalone:
            continue
        if marker == 0xDA or index + 2 > len(data):
            return None
        seglen = int.from_bytes(data[index:index + 2], 'big')
        if seglen < 2 or index + seglen > len(data):
            return None
        if marker in sof and seglen >= 7:
            height = int.from_bytes(data[index + 3:index + 5], 'big')
            width = int.from_bytes(data[index + 5:index + 7], 'big')
            if width > 0 and height > 0:
                return width, height
            return None
        index += seglen
    return None


def parse_webp_size(data):
    if len(data) < 16 or data[:4] != b'RIFF' or data[8:12] != b'WEBP':
        return None
    index = 12
    while index + 8 <= len(data):
        tag = data[index:index + 4]
        size = int.from_bytes(data[index + 4:index + 8], 'little')
        payload = index + 8
        if size < 0 or payload + size > len(data):
            return None
        if tag == b'VP8X' and size >= 10:
            width = 1 + int.from_bytes(data[payload + 4:payload + 7], 'little')
            height = 1 + int.from_bytes(data[payload + 7:payload + 10], 'little')
            if width > 0 and height > 0:
                return width, height
        elif tag == b'VP8 ':
            sync = data[payload:payload + size].find(b'\x9d\x01\x2a')
            if sync >= 0 and payload + sync + 7 <= len(data):
                width = int.from_bytes(data[payload + sync + 3:payload + sync + 5], 'little') & 0x3FFF
                height = int.from_bytes(data[payload + sync + 5:payload + sync + 7], 'little') & 0x3FFF
                if width > 0 and height > 0:
                    return width, height
        elif tag == b'VP8L' and size >= 5 and data[payload] == 0x2F:
            bits = int.from_bytes(data[payload + 1:payload + 5], 'little')
            width = 1 + (bits & 0x3FFF)
            height = 1 + ((bits >> 14) & 0x3FFF)
            if width > 0 and height > 0:
                return width, height
        step = payload + size + (size & 1)
        if step <= index:
            return None
        index = step
    return None


def parse_image_size(data):
    if not isinstance(data, (bytes, bytearray)):
        return None
    if data[:2] == b'\xff\xd8':
        return parse_jpeg_size(data)
    if data[:4] == b'RIFF':
        return parse_webp_size(data)
    return None


def read_image_size(path, job=None):
    dims = parse_image_size(Path(path).read_bytes())
    if dims:
        return dims
    probe = find_executable('ffprobe') or 'ffprobe'
    args = [probe, '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', str(path)]
    if job is not None:
        payload = json.loads(run(job, args))
    else:
        proc = subprocess.run(args, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            raise RuntimeError('无法读取关键帧尺寸')
        payload = json.loads(proc.stdout.decode('utf-8', errors='replace'))
    stream = (payload.get('streams') or [{}])[0]
    width = int(stream.get('width') or 0)
    height = int(stream.get('height') or 0)
    if width <= 0 or height <= 0:
        raise RuntimeError('无法读取关键帧尺寸')
    return width, height


def download_frame_source(job, target, root):
    for leftover in root.glob('frames-source.*'):
        leftover.unlink(missing_ok=True)
    run(job, downloader_args() + [
        '-f', FRAME_DOWNLOAD_FORMAT,
        '--no-part',
        '-o', str(root / 'frames-source.%(ext)s'),
        '--', target,
    ])
    files = [path for path in root.glob('frames-source.*') if path.is_file() and not path.name.endswith('.part')]
    if len(files) != 1:
        raise RuntimeError('未找到可截取的视频。')
    return files[0]


def _append_frame(job, entry, total):
    with LOCK:
        frames = job.setdefault('frames', [])
        frames.append(entry)
        job['framesProgress'] = {'completed': len(frames), 'total': total}


def extract_settled_frames(job, url, media_url, timestamps, width, quality, fmt):
    """One cached <=720p download, then local accurate seeks and a settled pick per window."""
    source_path = None
    try:
        windows = list(job.get('frameWindows') or [])
        timestamps = normalize_frame_timestamps(timestamps, dedupe=not windows)
        width = clamp_frame_int(width, FRAME_DEFAULT_WIDTH, FRAME_MIN_WIDTH, FRAME_MAX_WIDTH)
        quality = clamp_frame_int(quality, FRAME_DEFAULT_QUALITY, FRAME_MIN_QUALITY, FRAME_MAX_QUALITY)
        fmt = normalize_frame_format(fmt)
        ext = frame_extension(fmt)
        mime = FRAME_MIME[ext]
        total = len(timestamps)
        job['frameFormat'] = fmt
        job['frameExt'] = ext
        job['frames'] = []
        job['framesProgress'] = {'completed': 0, 'total': total}
        targets = download_targets(url, media_url)
        if not targets:
            raise RuntimeError('未找到可下载的媒体地址。')
        root = Path(job['dir'])
        info = None
        target = None
        last_error = None
        for candidate in targets:
            if job['cancel'].is_set():
                return
            try:
                info = probe_media(job, candidate)
                target = candidate
                break
            except Exception as exc:
                last_error = exc
                if '直播' in str(exc) or '单个视频' in str(exc):
                    raise
                log_event({'event': 'media.target-fallback', 'stage': 'probe', 'reason': str(exc)})
        if not target:
            raise last_error or RuntimeError('媒体提取失败：链接已失效或格式不受支持。请更新 yt-dlp 后重试。')
        duration_s = float(info.get('duration') or 0)
        if duration_s > 0:
            job['duration'] = duration_s
        source_path = download_frame_source(job, target, root)
        if job['cancel'].is_set():
            return
        success = 0
        slot_cache = {}
        for index, requested in enumerate(timestamps):
            if job['cancel'].is_set():
                return
            window = windows[index] if index < len(windows) and isinstance(windows[index], dict) else {}
            slot_key = (
                round(float(requested), 3),
                round(float(window.get('targetSec', requested)), 3),
                window.get('windowStartSec', window.get('start')),
                window.get('windowEndSec', window.get('end')),
                window.get('visualNeed'),
                bool(window.get('exact')),
            )
            cached = slot_cache.get(slot_key)
            if cached is not None:
                cached_entry, cached_path = cached
                entry = dict(cached_entry)
                entry['index'] = index
                if entry.get('ok') and cached_path is not None and cached_path.is_file():
                    out_path = root / f'frame-{index:05d}.{ext}'
                    shutil.copy2(cached_path, out_path)
                    success += 1
                _append_frame(job, entry, total)
                continue
            moments = settle_sample_times(
                window.get('targetSec', requested),
                window.get('windowStartSec', window.get('start')),
                window.get('windowEndSec', window.get('end')),
                window.get('visualNeed'),
                duration_s,
                exact=bool(window.get('exact')),
            )
            cand_paths = []
            picked = []
            requested_sec = round(float(requested), 3)
            entry = {
                'index': index,
                'requestedSec': requested_sec,
                'actualSec': moments[-1] if moments else requested_sec,
                'timestampSec': moments[-1] if moments else requested_sec,
                'ok': False,
                'error': 'frame-failed',
            }
            try:
                for ordinal, moment in enumerate(moments):
                    if job['cancel'].is_set():
                        return
                    cand = root / f'cand-{index:05d}-{ordinal}.{ext}'
                    cand_paths.append(cand)
                    try:
                        try:
                            run(job, build_settled_frame_ffmpeg_args(str(source_path), cand, moment, width, quality, fmt))
                        except Exception as exc:
                            message = str(exc).lower()
                            if fmt == 'webp' and not job['cancel'].is_set() and ('libwebp' in message or 'encoder' in message) and not ffmpeg_has_webp_encoder():
                                fmt = 'jpeg'
                                ext = frame_extension(fmt)
                                mime = FRAME_MIME[ext]
                                job['frameFormat'] = fmt
                                job['frameExt'] = ext
                                cand = root / f'cand-{index:05d}-{ordinal}.{ext}'
                                cand_paths.append(cand)
                                run(job, build_settled_frame_ffmpeg_args(str(source_path), cand, moment, width, quality, fmt))
                            else:
                                raise
                        if not cand.is_file() or cand.stat().st_size <= 0:
                            continue
                        try:
                            pixel_w, pixel_h = read_image_size(cand, job)
                        except Exception:
                            pixel_w, pixel_h = 0, 0
                        score = score_image_file(cand)
                        blank = is_blank_image_file(cand) or bool(score and score.get('isBlackOrBlank'))
                        row = {
                            'timestampSec': round(float(moment), 3),
                            'path': cand,
                            'ok': not blank,
                            'blank': blank,
                            'isBlackOrBlank': blank,
                            'width': pixel_w,
                            'height': pixel_h,
                        }
                        if isinstance(score, dict):
                            row.update(score)
                            row['isBlackOrBlank'] = blank or bool(score.get('isBlackOrBlank'))
                            row['blank'] = row['isBlackOrBlank']
                            row['ok'] = not row['blank']
                        picked.append(row)
                    except Exception as exc:
                        if job['cancel'].is_set():
                            raise
                        log_event({'event': 'media.frame-candidate', 'reason': sanitize_event_error(exc)})
                winner = pick_settled(picked)
                out_path = root / f'frame-{index:05d}.{ext}'
                if winner is None:
                    entry = {
                        'index': index,
                        'requestedSec': requested_sec,
                        'actualSec': moments[-1] if moments else requested_sec,
                        'timestampSec': moments[-1] if moments else requested_sec,
                        'ok': False,
                        'blank': True,
                        'isBlackOrBlank': True,
                        'error': 'blank-frame',
                    }
                else:
                    actual = round(float(winner.get('timestampSec') or requested_sec), 3)
                    src_path = Path(winner['path'])
                    out_path.unlink(missing_ok=True)
                    if src_path.is_file():
                        os.replace(src_path, out_path)
                    if not out_path.is_file() or out_path.stat().st_size <= 0:
                        raise RuntimeError('关键帧为空')
                    entry = {
                        'index': index,
                        'requestedSec': requested_sec,
                        'actualSec': actual,
                        'width': int(winner.get('width') or 0),
                        'height': int(winner.get('height') or 0),
                        'bytes': out_path.stat().st_size,
                        'mime': mime,
                        'ok': True,
                    }
                    entry.update(_metric_fields(winner, requested_sec, actual))
                    entry['isBlackOrBlank'] = False
                    entry['blank'] = False
                    success += 1
            finally:
                for path in cand_paths:
                    try:
                        if path.is_file():
                            path.unlink(missing_ok=True)
                    except OSError:
                        pass
            cached_out = root / f'frame-{index:05d}.{ext}'
            slot_cache[slot_key] = (dict(entry), cached_out if entry.get('ok') and cached_out.is_file() else None)
            _append_frame(job, entry, total)
        if job['cancel'].is_set():
            return
        _attach_discovered(job, source_path, duration_s)
        if success <= 0:
            job.update(status='error', error='关键帧提取失败。')
            log_event('media.job-error', jobId=job.get('id'), error='关键帧提取失败。')
        else:
            job['status'] = 'ready'
    except Exception as exc:
        if not job['cancel'].is_set():
            if any(item.get('ok') for item in job.get('frames') or []):
                job['status'] = 'ready'
            else:
                job.update(status='error', error=str(exc))
            log_event('media.job-error', jobId=job.get('id'), error=sanitize_event_error(exc))
    finally:
        if source_path is not None:
            try:
                Path(source_path).unlink(missing_ok=True)
            except OSError:
                pass
        if job['cancel'].is_set():
            shutil.rmtree(job['dir'], ignore_errors=True)


def extract_frames(job, url, media_url, timestamps, width, quality, fmt):
    if job.get('frameWindows'):
        return extract_settled_frames(job, url, media_url, timestamps, width, quality, fmt)
    source_path = None
    try:
        timestamps = normalize_frame_timestamps(timestamps)
        width = clamp_frame_int(width, FRAME_DEFAULT_WIDTH, FRAME_MIN_WIDTH, FRAME_MAX_WIDTH)
        quality = clamp_frame_int(quality, FRAME_DEFAULT_QUALITY, FRAME_MIN_QUALITY, FRAME_MAX_QUALITY)
        fmt = normalize_frame_format(fmt)
        ext = frame_extension(fmt)
        mime = FRAME_MIME[ext]
        total = len(timestamps)
        job['frameFormat'] = fmt
        job['frameExt'] = ext
        job['frames'] = []
        job['framesProgress'] = {'completed': 0, 'total': total}
        candidates = download_targets(url, media_url)
        if not candidates:
            raise RuntimeError('未找到可下载的媒体地址。')
        root = Path(job['dir'])
        info = None
        target = None
        last_error = None
        for candidate in candidates:
            if job['cancel'].is_set():
                return
            try:
                info = probe_media(job, candidate)
                target = candidate
                break
            except Exception as exc:
                last_error = exc
                if '直播' in str(exc) or '单个视频' in str(exc):
                    raise
                log_event({'event': 'media.target-fallback', 'stage': 'probe', 'reason': str(exc)})
        if not target:
            raise last_error or RuntimeError('媒体提取失败：链接已失效或格式不受支持。请更新 yt-dlp 后重试。')
        duration_s = float(info.get('duration') or 0)
        if duration_s > 0:
            job['duration'] = duration_s
        stream_url = select_video_stream_url(info, FRAME_MAX_HEIGHT)
        header_map = headers_for_stream(info, stream_url)
        direct_url = stream_url if is_direct_http_media(stream_url) and not headers_need_secrets(header_map) else None
        safe_headers = header_map if direct_url else None
        mode = 'direct' if direct_url else 'download'
        consecutive_failures = 0
        download_error = None
        success = 0
        cursor = 0
        plan = list(enumerate(timestamps))
        while cursor < total:
            if job['cancel'].is_set():
                return
            index, requested = plan[cursor]
            actual = clamp_frame_timestamp(requested, duration_s)
            out_path = root / f'frame-{index:05d}.{ext}'
            try:
                if mode == 'download' and source_path is None:
                    if download_error is not None:
                        raise download_error
                    try:
                        source_path = download_frame_source(job, target, root)
                    except Exception as exc:
                        if job['cancel'].is_set():
                            raise
                        download_error = exc
                        raise
                    if job['cancel'].is_set():
                        return
                src = direct_url if mode == 'direct' else str(source_path)
                header_arg = safe_headers if mode == 'direct' else None
                out_path.unlink(missing_ok=True)
                try:
                    run(job, build_frame_ffmpeg_args(src, out_path, actual, width, quality, fmt, headers=header_arg))
                except Exception as exc:
                    msg = str(exc).lower()
                    if fmt == 'webp' and not job['cancel'].is_set() and ('libwebp' in msg or 'encoder' in msg) and not ffmpeg_has_webp_encoder():
                        fmt = 'jpeg'
                        ext = frame_extension(fmt)
                        mime = FRAME_MIME[ext]
                        job['frameFormat'] = fmt
                        job['frameExt'] = ext
                        out_path = root / f'frame-{index:05d}.{ext}'
                        out_path.unlink(missing_ok=True)
                        run(job, build_frame_ffmpeg_args(src, out_path, actual, width, quality, fmt, headers=header_arg))
                    else:
                        raise
                if not out_path.is_file() or out_path.stat().st_size <= 0:
                    raise RuntimeError('关键帧为空')
                pixel_w, pixel_h = read_image_size(out_path, job)
                if is_blank_image_file(out_path):
                    out_path.unlink(missing_ok=True)
                    entry = {
                        'index': index,
                        'requestedSec': round(float(requested), 3),
                        'actualSec': round(float(actual), 3),
                        'width': pixel_w,
                        'height': pixel_h,
                        'ok': False,
                        'blank': True,
                        'error': 'blank-frame',
                    }
                    consecutive_failures = 0
                else:
                    entry = {
                        'index': index,
                        'requestedSec': round(float(requested), 3),
                        'actualSec': round(float(actual), 3),
                        'width': pixel_w,
                        'height': pixel_h,
                        'bytes': out_path.stat().st_size,
                        'mime': mime,
                        'ok': True,
                    }
                    success += 1
                    consecutive_failures = 0
            except Exception as exc:
                if job['cancel'].is_set():
                    raise
                try:
                    out_path.unlink(missing_ok=True)
                except OSError:
                    pass
                if mode == 'direct':
                    consecutive_failures += 1
                    # A one- or two-frame job can never reach the three-strike
                    # limit, so the last direct failure has to try download.
                    small_job_exhausted = total < FRAME_DIRECT_FAIL_LIMIT and cursor + 1 >= total
                    if consecutive_failures >= FRAME_DIRECT_FAIL_LIMIT or small_job_exhausted:
                        mode = 'download'
                        consecutive_failures = 0
                        continue
                entry = {
                    'index': index,
                    'requestedSec': round(float(requested), 3),
                    'actualSec': round(float(actual), 3),
                    'ok': False,
                    'error': sanitize_event_error(exc),
                }
            _append_frame(job, entry, total)
            cursor += 1
        if job['cancel'].is_set():
            return
        _attach_discovered(job, source_path, duration_s)
        if success <= 0:
            job.update(status='error', error='关键帧提取失败。')
            log_event('media.job-error', jobId=job.get('id'), error='关键帧提取失败。')
        else:
            job['status'] = 'ready'
    except Exception as exc:
        if not job['cancel'].is_set():
            if any(item.get('ok') for item in job.get('frames') or []):
                job['status'] = 'ready'
            else:
                job.update(status='error', error=str(exc))
            log_event('media.job-error', jobId=job.get('id'), error=sanitize_event_error(exc))
    finally:
        if source_path is not None:
            try:
                Path(source_path).unlink(missing_ok=True)
            except OSError:
                pass
        if job['cancel'].is_set():
            shutil.rmtree(job['dir'], ignore_errors=True)


ANALYSIS_LOCK = threading.Lock()


def _parse_mps_ratio(raw, default):
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError, AttributeError):
        return default
    if not math.isfinite(value) or value < 0.0 or value > 1.0:
        return default
    return value


def _format_mps_ratio(value):
    return str(value)


_STRTOD_PREFIX_RE = re.compile(
    r'^[ \t\n\v\f\r]*'
    r'(?P<value>[+-]?(?:'
    r'(?P<hex>0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)(?:[pP][+-]?[0-9]+)?)'
    r'|(?P<dec>(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)'
    r'))'
)


def _parse_strtod_prefix(raw):
    """Match C strtod() prefix parsing in the C locale for finite values."""
    if raw is None:
        return 0.0
    match = _STRTOD_PREFIX_RE.match(str(raw))
    if not match:
        return 0.0
    token = match.group('value')
    try:
        value = float.fromhex(token) if match.group('hex') else float(token)
    except (ValueError, OverflowError):
        return 0.0
    return value if math.isfinite(value) else 0.0


def _apply_analysis_resource_env(env, source_env=None):
    """Fill analysis subprocess env with anti-stutter defaults; never override explicit values."""
    source = env if source_env is None else source_env
    high_set = 'PYTORCH_MPS_HIGH_WATERMARK_RATIO' in env
    low_set = 'PYTORCH_MPS_LOW_WATERMARK_RATIO' in env
    high = _parse_mps_ratio(source.get('PAGELENS_MPS_HIGH_WATERMARK_RATIO', '0.35'), 0.35)
    low = _parse_mps_ratio(source.get('PAGELENS_MPS_LOW_WATERMARK_RATIO', '0.2'), 0.2)
    if high > 0.0 and low > high:
        low = high
    if not high_set:
        formatted_high = _format_mps_ratio(high)
        emitted_high = float(formatted_high)
        skip_high = False
        if low_set and emitted_high > 0.0:
            existing_low = _parse_strtod_prefix(env['PYTORCH_MPS_LOW_WATERMARK_RATIO'])
            if existing_low > emitted_high:
                # Preserve PyTorch's own high watermark rather than colliding with the caller's low watermark.
                skip_high = True
        if not skip_high:
            env['PYTORCH_MPS_HIGH_WATERMARK_RATIO'] = formatted_high
            if not low_set:
                env['PYTORCH_MPS_LOW_WATERMARK_RATIO'] = _format_mps_ratio(low)

    env.setdefault('PAGELENS_ANALYSIS_NICE', '10')
    env.setdefault('PAGELENS_GPU_YIELD_MS', '25')
    return env


def analyze_job(job):
    try:
        with ANALYSIS_LOCK:
            if job['cancel'].is_set():
                return
            output = Path(job['dir']) / 'analysis.json'
            env = os.environ.copy()
            thread_cap = os.environ.get('PAGELENS_ANALYSIS_THREADS', '2')
            for key in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'NUMEXPR_NUM_THREADS', 'VECLIB_MAXIMUM_THREADS'):
                env.setdefault(key, thread_cap)
            _apply_analysis_resource_env(env)
            run(job, [sys.executable, str(Path(__file__).with_name('audio_analysis.py')), job['dir'], str(output)], env=env)
            job['analysis'] = json.loads(output.read_text(encoding='utf-8'))
            job['analysisStatus'] = 'ready'
    except Exception as exc:
        job['analysisStatus'] = 'error'
        job['analysisError'] = '声音分析未完成。请安装 tools/requirements-audio.txt，并确认 HF_TOKEN 可访问 pyannote/speaker-diarization-community-1。'
        log_event('media.analysis-error', jobId=job.get('id'), error=sanitize_event_error(exc))


def cancel(job):
    with LOCK:
        job['cancel'].set()
        proc = job.get('process')
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    if not proc:
        shutil.rmtree(job['dir'], ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def allowed(self):
        origin = self.headers.get('Origin', '')
        return not origin or origin == 'null' or origin.startswith('chrome-extension://')

    def cors_headers(self):
        origin = self.headers.get('Origin')
        if self.allowed() and origin:
            self.send_header('Access-Control-Allow-Origin', origin)
            self.send_header('Vary', 'Origin')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type, Access-Control-Request-Private-Network')

    def reply(self, code, data, mime='application/json'):
        try:
            body = json.dumps(data, ensure_ascii=False).encode() if mime == 'application/json' else data
            self.send_response(code)
            self.cors_headers()
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_OPTIONS(self):
        if not self.allowed():
            return self.reply(403, {'error': 'Origin denied'})
        self.send_response(204)
        self.cors_headers()
        self.send_header('Access-Control-Max-Age', '600')
        self.end_headers()

    def json_content_type(self):
        return self.headers.get('Content-Type', '').split(';')[0].strip().lower() == 'application/json'

    def shutdown_allowed(self):
        """Loopback clients omit Origin. Opaque Origin: null must not cancel jobs."""
        origin = self.headers.get('Origin')
        if origin is None:
            origin = ''
        if origin == 'null':
            return False
        if origin and not origin.startswith('chrome-extension://'):
            return False
        return self.json_content_type()

    def do_POST(self):
        if urlparse(self.path).path == '/shutdown':
            if not self.shutdown_allowed():
                return self.reply(403, {'error': 'Origin or content type denied'})
            self.reply(200, {'ok': True})
            # Reply first. server.shutdown() waits for serve_forever and must not run on this thread.
            threading.Thread(target=shutdown_service, args=(self.server,), daemon=True).start()
            return
        if not self.allowed() or not self.json_content_type():
            return self.reply(403, {'error': 'Origin or content type denied'})
        pieces = self.path.strip('/').split('/')
        if len(pieces) == 3 and pieces[0] == 'jobs' and pieces[2] == 'analysis':
            with LOCK:
                job = JOBS.get(pieces[1])
                if not job or job['status'] != 'ready':
                    return self.reply(409, {'error': '音轨尚未准备好'})
                if not job.get('analysisStatus'):
                    job['analysisStatus'] = 'running'
                    threading.Thread(target=analyze_job, args=(job,), daemon=True).start()
                return self.reply(202, {'status': job['analysisStatus']})
        if self.path != '/jobs':
            return self.reply(404, {})
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 65536:
                raise ValueError('Invalid body size')
            data = json.loads(self.rfile.read(length))
            for value in (data['url'], data.get('mediaUrl') or data['url']):
                if urlparse(value).scheme not in ('http', 'https'):
                    raise ValueError('Only HTTP media URLs are accepted')
            purpose = data.get('purpose', 'audio')
            if purpose not in ('audio', 'transcript', 'frames'):
                raise ValueError('Invalid purpose')
            frame_windows = None
            frame_discover = None
            if purpose == 'frames' and 'windows' in data and data.get('windows') is not None:
                raw_timestamps = normalize_frame_timestamps(data.get('timestamps'), dedupe=False)
                frame_windows = normalize_frame_windows(data.get('windows'), raw_timestamps)
                width, quality, fmt = frame_encode_options(data)
                frame_request = (raw_timestamps, width, quality, fmt)
            else:
                frame_request = parse_frame_request(data) if purpose == 'frames' else None
            if frame_request is not None and 'discover' in data and data.get('discover') is not None:
                frame_discover = normalize_frame_discover(data.get('discover'))
            with LOCK:
                purposes = FRAME_PURPOSES if purpose == 'frames' else AUDIO_PURPOSES
                if active_job_count(purposes) >= MAX_ACTIVE_JOBS:
                    return self.reply(429, {'error': '已有提取任务，请稍后重试。'})
                key = uuid.uuid4().hex
                job = {'id': key, 'purpose': purpose, 'status': 'extracting', 'dir': tempfile.mkdtemp(prefix='pagelens-media-'), 'created': time.time(), 'cancel': threading.Event(), 'process': None}
                if frame_request:
                    timestamps, width, quality, fmt = frame_request
                    job['frameFormat'] = fmt
                    job['frameExt'] = frame_extension(fmt)
                    job['frames'] = []
                    job['framesProgress'] = {'completed': 0, 'total': len(timestamps)}
                    if frame_windows is not None:
                        job['frameWindows'] = frame_windows
                    if frame_discover is not None:
                        job['frameDiscover'] = frame_discover
                JOBS[key] = job
            if frame_request:
                threading.Thread(target=extract_frames, args=(job, data['url'], data.get('mediaUrl'), *frame_request), daemon=True).start()
            else:
                threading.Thread(target=extract, args=(job, data['url'], data.get('mediaUrl')), daemon=True).start()
            self.reply(202, {'id': key})
        except (ValueError, KeyError):
            self.reply(400, {'error': 'Invalid request'})

    def do_GET(self):
        if not self.allowed():
            return self.reply(403, {})
        if self.path in ('/health', '/'):
            return self.reply(200, health_payload())
        pieces = self.path.strip('/').split('/')
        job = JOBS.get(pieces[1]) if len(pieces) >= 2 and pieces[0] == 'jobs' else None
        if not job:
            return self.reply(404, {})
        job['created'] = time.time()
        if len(pieces) == 3 and pieces[2] == 'analysis':
            payload = {'status': job.get('analysisStatus', 'missing'), 'error': job.get('analysisError'), 'result': job.get('analysis')}
            if payload['status'] == 'running':
                try:
                    partial = json.loads((Path(job['dir']) / 'analysis.json').read_text(encoding='utf-8'))
                except (OSError, ValueError):
                    pass
                else:
                    if isinstance(partial, dict) and 'spans' in partial:
                        payload['partial'] = partial
            return self.reply(200, payload)
        if len(pieces) == 3 and pieces[2] == 'subtitles':
            return self.reply(200, {'subtitles': job.get('subtitles') or []})
        if len(pieces) == 2:
            payload = {k: job[k] for k in ('id', 'status', 'error', 'duration', 'parts', 'subtitles', 'subtitlesComplete', 'frames', 'framesProgress') if k in job}
            if 'discovered' in job:
                payload['discovered'] = job['discovered']
            return self.reply(200, payload)
        if len(pieces) == 4 and pieces[2] == 'frame' and pieces[3].isdigit():
            return self.reply_frame(job, int(pieces[3]))
        if len(pieces) == 4 and pieces[2] in ('audio', 'background') and pieces[3].isdigit() and job['status'] == 'ready':
            if pieces[2] == 'background' and isinstance(job.get('analysis'), dict) and not job['analysis'].get('background'):
                return self.reply(404, {'error': '音轨尚未生成'})
            index = int(pieces[3])
            if index < len(job.get('parts', [])):
                prefix = 'background' if pieces[2] == 'background' else 'part'
                path = Path(job['dir']) / f'{prefix}-{index:05d}.wav'
                if not path.is_file():
                    return self.reply(404, {'error': '音轨尚未生成'})
                return self.reply(200, path.read_bytes(), 'audio/wav')
        self.reply(404, {})

    def reply_frame(self, job, index):
        """Serve one finished frame while the job is running or ready."""
        if job.get('status') not in ('extracting', 'ready') or not 0 <= index <= FRAME_MAX_COUNT - 1:
            return self.reply(404, {})
        entry = next((item for item in job.get('frames') or [] if item.get('index') == index), None)
        if not entry or not entry.get('ok'):
            return self.reply(404, {})
        ext = job.get('frameExt') or 'webp'
        if ext not in FRAME_MIME:
            return self.reply(404, {})
        root = Path(job['dir'])
        path = root / f'frame-{index:05d}.{ext}'
        try:
            path.resolve().relative_to(root.resolve())
            body = path.read_bytes()
        except (OSError, ValueError):
            return self.reply(404, {})
        if not body:
            return self.reply(404, {})
        return self.reply(200, body, FRAME_MIME[ext])

    def do_DELETE(self):
        if not self.allowed():
            return self.reply(403, {})
        key = self.path.removeprefix('/jobs/')
        job = JOBS.pop(key, None)
        if job:
            cancel(job)
        self.reply(200, {'ok': True})


def shutdown_service(server):
    """Cancel active jobs and stop a loopback server. Runs off the request thread."""
    time.sleep(0.05)
    with LOCK:
        jobs = list(JOBS.values())
        JOBS.clear()
    for job in jobs:
        try:
            cancel(job)
        except Exception:
            pass
    server.shutdown()
    try:
        server.server_close()
    except Exception:
        pass


def _port_open(port):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.settimeout(0.2)
        return sock.connect_ex(('127.0.0.1', int(port))) == 0
    except OSError:
        return False
    finally:
        sock.close()


def restart(port):
    """Stop a confirmed pagelens-media listener, then ensure() with the current environment."""
    port = int(port)
    if probe(port):
        request = urllib.request.Request(
            f'http://127.0.0.1:{port}/shutdown',
            data=b'{}',
            method='POST',
            headers={'Accept': 'application/json', 'Content-Type': 'application/json'},
        )
        try:
            with urllib.request.urlopen(request, timeout=2) as response:
                response.read()
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            pass
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and _port_open(port):
            time.sleep(0.05)
    return ensure(port)


def reap():
    last_cache_clean = 0
    while True:
        time.sleep(60)
        with LOCK:
            expired = [key for key, job in JOBS.items() if time.time() - job['created'] > 14400]
            for key in expired:
                cancel(JOBS.pop(key))
        if time.time() - last_cache_clean > 3600:
            clean_cache()
            last_cache_clean = time.time()


def serve(port):
    global PORT
    PORT = int(port)
    clean_cache()
    threading.Thread(target=reap, daemon=True).start()
    log_event(f'PageLens media helper: http://127.0.0.1:{PORT}')
    try:
        ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
    except OSError as exc:
        busy = getattr(exc, 'errno', None) in (errno.EADDRINUSE, 48)
        if busy and probe(PORT):
            log_event(f'already http://127.0.0.1:{PORT}')
            return
        if busy:
            raise SystemExit(f'端口 {PORT} 已被其他程序占用，不是 PageLens 媒体服务。') from exc
        raise


def spawn_detached(port):
    script = str(Path(__file__).resolve())
    args = [sys.executable, script, '--port', str(int(port))]
    if os.name == 'nt':
        subprocess.Popen(args, close_fds=True, start_new_session=True)
        return
    child = os.fork()
    if child > 0:
        return
    os.setsid()
    if os.fork() > 0:
        os._exit(0)
    log = Path(tempfile.gettempdir()) / 'pagelens-media-helper.log'
    sys.stdout.flush()
    sys.stderr.flush()
    with open(os.devnull, 'rb') as devnull, open(log, 'ab') as handle:
        os.dup2(devnull.fileno(), sys.stdin.fileno())
        os.dup2(handle.fileno(), sys.stdout.fileno())
        os.dup2(handle.fileno(), sys.stderr.fileno())
    try:
        serve(port)
    finally:
        os._exit(0)


def ensure(port):
    if probe(port):
        print(f'already http://127.0.0.1:{int(port)}', flush=True)
        return 0
    spawn_detached(port)
    for _ in range(40):
        time.sleep(0.1)
        if probe(port):
            print(f'PageLens media helper: http://127.0.0.1:{int(port)}', flush=True)
            return 0
    start, create = launch_commands()
    raise SystemExit(
        '媒体服务启动失败。请在仓库根目录执行：\n'
        f'  {start}\n'
        f'若尚未建环境：{create}\n'
        f'日志：{Path(tempfile.gettempdir()) / "pagelens-media-helper.log"}'
    )


if __name__ == '__main__':
    enrich_path()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=DEFAULT_PORT)
    parser.add_argument('--ensure', action='store_true', help='若未就绪则在后台拉起后退出')
    parser.add_argument('--restart', action='store_true', help='确认是本服务后关闭，并按当前环境变量重新拉起')
    args = parser.parse_args()
    if args.restart:
        raise SystemExit(restart(args.port))
    if args.ensure:
        raise SystemExit(ensure(args.port))
    serve(args.port)
