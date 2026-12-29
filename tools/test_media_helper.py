"""Integration check with local media: real yt-dlp download and ffmpeg segmentation."""
import functools
import http.client
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

# Resolve the same helper module when unittest loads this file from the repo root.
if __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import audio_analysis
import media_helper as helper

HAS_MEDIA_TOOLS = all(helper.find_executable(name) for name in ('yt-dlp', 'ffmpeg', 'ffprobe'))
needs_media_tools = unittest.skipUnless(HAS_MEDIA_TOOLS, 'requires yt-dlp, ffmpeg and ffprobe')


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class MediaTest(unittest.TestCase):
    def test_analysis_polls_partial_while_running_and_result_when_ready(self):
        with tempfile.TemporaryDirectory() as root, ThreadingHTTPServer(('127.0.0.1', 0), helper.Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=2)
            job = {'status': 'ready', 'analysisStatus': 'running', 'dir': root}
            path = Path(root) / 'analysis.json'
            partial = {'stage': 'partial', 'revision': 1, 'spans': [{'start': 0, 'end': 10}]}
            running = {'status': 'running', 'error': None, 'result': None}

            def poll():
                conn.request('GET', '/jobs/progress-test/analysis')
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                return json.loads(response.read())

            try:
                with patch.dict(helper.JOBS, {'progress-test': job}):
                    self.assertEqual(poll(), running)
                    for invalid in ('{"spans":', '[]', '{}'):
                        path.write_text(invalid, encoding='utf-8')
                        self.assertEqual(poll(), running)
                    path.write_text(json.dumps(partial), encoding='utf-8')
                    self.assertEqual(poll(), {**running, 'partial': partial})

                    final = {**partial, 'stage': 'complete', 'revision': 3}
                    job.update(analysisStatus='ready', analysis=final)
                    self.assertEqual(poll(), {'status': 'ready', 'error': None, 'result': final})
            finally:
                conn.close()
                server.shutdown()
                thread.join(timeout=2)

    def test_analysis_failure_logs_bounded_redacted_stderr_tail(self):
        stderr = ('Omit this older line\n'
                  '  Model load failed: https://signed.example/raw?secret=hidden http://host.example/path\n'
                  '  RuntimeError: invalid token hf_do_not_log_me\n')
        job = {'cancel': threading.Event(), 'process': None}
        with patch.object(helper.subprocess, 'Popen') as popen, patch.object(helper, 'log_event') as log:
            proc = popen.return_value
            proc.returncode = 1
            proc.communicate.return_value = (b'', stderr.encode())
            with self.assertRaisesRegex(RuntimeError, '说话人分析失败'):
                helper.run(job, [sys.executable, 'audio_analysis.py'])
            event = log.call_args.args[0]
            self.assertEqual(event['event'], 'media.command-error')
            self.assertEqual(event['exit'], 1)
            self.assertEqual(event['errorClass'], 'analysis')
            self.assertEqual(event['detail'], 'Model load failed: [redacted] [redacted] RuntimeError: invalid token [redacted]')

            proc.communicate.return_value = (b'', (('x' * 280) + '\nRuntimeError: failed').encode())
            with self.assertRaises(RuntimeError):
                helper.run(job, [sys.executable, 'audio_analysis.py'])
            detail = log.call_args.args[0]['detail']
            self.assertEqual(len(detail), 240)
            self.assertTrue(detail.endswith('RuntimeError: failed'))

            with self.assertRaises(RuntimeError):
                helper.run(job, ['yt-dlp', 'https://example.test/audio_analysis.py'])
            self.assertNotIn('detail', log.call_args.args[0])
            self.assertEqual(log.call_args.args[0]['errorClass'], 'other')

    def test_analyze_job_failure_logs_sanitized_analysis_error(self):
        job = {
            'id': 'job-analyze-1',
            'cancel': threading.Event(),
            'dir': '/tmp/unused',
            'analysisStatus': 'running',
        }
        raw = (
            'Model load failed https://signed.example/raw?secret=hidden '
            'hf_do_not_log_me ' + ('x' * 300)
        )
        with patch.object(helper, 'run', side_effect=RuntimeError(raw)), patch.object(helper, 'log_event') as log:
            helper.analyze_job(job)
        self.assertEqual(job['analysisStatus'], 'error')
        self.assertEqual(
            job['analysisError'],
            '声音分析未完成。请安装 tools/requirements-audio.txt，并确认 HF_TOKEN 可访问 pyannote/speaker-diarization-community-1。',
        )
        self.assertNotIn('signed.example', job['analysisError'])
        log.assert_called_once_with(
            'media.analysis-error',
            jobId='job-analyze-1',
            error=log.call_args.kwargs['error'],
        )
        error = log.call_args.kwargs['error']
        self.assertNotIn('signed.example', error)
        self.assertNotIn('hf_do_not_log_me', error)
        self.assertNotIn('https://', error)
        self.assertIn('[redacted]', error)
        self.assertEqual(len(error), 240)
        self.assertTrue(error.startswith('Model load failed [redacted] [redacted]'))

    @needs_media_tools
    def test_full_download_and_segments(self):
        with tempfile.TemporaryDirectory() as source, tempfile.TemporaryDirectory() as output:
            file = str(Path(source) / 'complete.mp4')
            subprocess.run([helper.executable('ffmpeg'), '-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x90:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '7', '-c:v', 'libx264', '-c:a', 'aac', file], check=True)
            server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=source))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            job = {'dir': output, 'cancel': threading.Event(), 'process': None}
            original = helper.PART_SECONDS
            helper.PART_SECONDS = 2
            try:
                helper.extract(job, f'http://127.0.0.1:{server.server_port}/complete.mp4', None)
                self.assertEqual(job['status'], 'ready', job.get('error'))
                self.assertEqual(len(job['parts']), 4)
                self.assertAlmostEqual(sum(p['duration'] for p in job['parts']), job['duration'], delta=.1)
                self.assertGreater(job['parts'][-1]['start'], 5.9)
                self.assertEqual(len(list(Path(output).glob('source.*'))), 0)
                helper.cancel(job)
                self.assertFalse(Path(output).exists())
            finally:
                helper.PART_SECONDS = original
                server.shutdown()
                server.server_close()

    def test_health_cors_and_ensure_when_running(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), helper.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        port = server.server_port
        origin = 'chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef'
        try:
            self.assertTrue(helper.probe(port))
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
            conn.request('OPTIONS', '/jobs', headers={
                'Origin': origin,
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Private-Network': 'true',
            })
            preflight = conn.getresponse()
            self.assertEqual(preflight.status, 204)
            self.assertEqual(preflight.getheader('Access-Control-Allow-Private-Network'), 'true')
            preflight.read()
            conn.request('GET', '/health', headers={'Origin': origin})
            health = conn.getresponse()
            body = json.loads(health.read().decode())
            self.assertEqual(health.status, 200)
            self.assertEqual(body['service'], 'pagelens-media')
            self.assertEqual(health.getheader('Access-Control-Allow-Private-Network'), 'true')
            conn.request('OPTIONS', '/health', headers={'Origin': 'null', 'Access-Control-Request-Private-Network': 'true'})
            null_origin = conn.getresponse()
            self.assertEqual(null_origin.status, 204)
            null_origin.read()
            conn.close()
            with patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(helper.ensure(port), 0)
        finally:
            server.shutdown()
            server.server_close()

    @needs_media_tools
    def test_cache_hit_and_cleanup(self):
        with tempfile.TemporaryDirectory() as source, tempfile.TemporaryDirectory() as cache_dir, tempfile.TemporaryDirectory() as out1, tempfile.TemporaryDirectory() as out2:
            file = str(Path(source) / 'test_video.mp4')
            subprocess.run([helper.executable('ffmpeg'), '-v', 'error', '-f', 'lavfi', '-i', 'color=s=160x90:r=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '4', '-c:v', 'libx264', '-c:a', 'aac', file], check=True)
            server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=source))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            orig_cache = helper.CACHE_DIR
            orig_part = helper.PART_SECONDS
            helper.CACHE_DIR = Path(cache_dir)
            helper.PART_SECONDS = 2
            try:
                target_url = f'http://127.0.0.1:{server.server_port}/test_video.mp4'
                job1 = {'dir': out1, 'cancel': threading.Event(), 'process': None}
                helper.extract(job1, target_url, None)
                self.assertEqual(job1['status'], 'ready')
                cached = [p for p in Path(cache_dir).iterdir() if p.is_dir()]
                self.assertEqual(len(cached), 1)
                self.assertRegex(cached[0].name, r'^127-test_video-p2-[0-9a-f]{8}$')
                self.assertEqual((cached[0] / 'source.txt').read_text(encoding='utf-8').strip(), target_url)

                # Second extract should hit cache even if server is shut down!
                server.shutdown()
                server.server_close()

                job2 = {'dir': out2, 'cancel': threading.Event(), 'process': None}
                helper.extract(job2, target_url, None)
                self.assertEqual(job2['status'], 'ready')
                self.assertEqual(len(job2['parts']), len(job1['parts']))
                self.assertEqual(job2['duration'], job1['duration'])

                # Test cleanup
                helper.CACHE_MAX_AGE_SECONDS = -1
                helper.clean_cache()
                self.assertEqual(len(list(Path(cache_dir).iterdir())), 0)
            finally:
                helper.CACHE_DIR = orig_cache
                helper.PART_SECONDS = orig_part
                helper.CACHE_MAX_AGE_SECONDS = 7 * 86400


class TranscriptTest(unittest.TestCase):
    def test_subtitles_stop_before_audio_download(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as cache:
            job = {'dir': root, 'purpose': 'transcript', 'cancel': threading.Event()}
            cues = [{'start': 0, 'end': 5, 'src': 'Complete subtitles'}]
            with patch.object(helper, 'CACHE_DIR', Path(cache)), patch.object(helper, 'downloader_args', return_value=['yt-dlp']), patch.object(helper, 'fetch_subtitles', return_value=cues), patch.object(helper, 'run', return_value=json.dumps({'duration': 5}).encode()) as run:
                helper.extract(job, 'https://fixture.test/subtitles', None)
            self.assertEqual(job['status'], 'ready')
            self.assertEqual(job['subtitles'], cues)
            self.assertEqual(job['parts'], [])
            self.assertEqual(run.call_count, 1, 'only metadata extraction, no download or ffmpeg')

    def test_direct_failure_retries_only_selected_language(self):
        with tempfile.TemporaryDirectory() as root:
            job = {'cancel': threading.Event()}
            info = {'subtitles': {'en': [{'ext': 'json3', 'url': 'https://fixture.test/en'}], 'fr': [{'ext': 'vtt', 'url': 'https://fixture.test/fr'}]}}
            def download(_job, args):
                self.assertEqual(args[args.index('--sub-langs') + 1], '^en$')
                Path(root, 'sub.en.vtt').write_text('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\nComplete subtitles\n')
                return b''
            with patch.object(helper.urllib.request, 'urlopen', side_effect=TimeoutError()), patch.object(helper, 'downloader_args', return_value=['yt-dlp']), patch.object(helper, 'run', side_effect=download) as run:
                cues = helper.fetch_subtitles(job, 'https://fixture.test/video', info, Path(root))
            self.assertTrue(cues)
            self.assertEqual(run.call_count, 1)

    def test_throttled_auto_translation_falls_back_to_original_captions(self):
        with tempfile.TemporaryDirectory() as root:
            job = {'cancel': threading.Event()}
            info = {'language': 'en', 'automatic_captions': {
                'zh-Hans': [{'ext': 'json3', 'url': 'https://fixture.test/zh'}],
                'en-orig': [{'ext': 'json3', 'url': 'https://fixture.test/en'}]}}
            body = json.dumps({'events': [{'tStartMs': 0, 'dDurationMs': 2000, 'segs': [{'utf8': 'Hello'}, {'utf8': ' world.', 'tOffsetMs': 500}]}]})
            def urlopen(req, timeout=0):
                if req.full_url.endswith('/zh'):
                    raise TimeoutError()
                return io.BytesIO(body.encode())
            with patch.object(helper.urllib.request, 'urlopen', side_effect=urlopen), patch.object(helper, 'downloader_args', return_value=['yt-dlp']), patch.object(helper, 'run', side_effect=RuntimeError('429')):
                cues = helper.fetch_subtitles(job, 'https://fixture.test/video', info, Path(root))
            self.assertEqual([c['src'] for c in cues], ['Hello world.'])

    def test_region_tagged_language_matches_base_orig_auto_captions_first(self):
        with tempfile.TemporaryDirectory() as root:
            job = {'cancel': threading.Event()}
            info = {
                'language': 'en-US',
                'subtitles': {},
                'automatic_captions': {
                    'zh-Hans': [{'ext': 'json3', 'url': 'https://fixture.test/zh-429'}],
                    'ar-orig': [{'ext': 'json3', 'url': 'https://fixture.test/ar-orig'}],
                    'en': [{'ext': 'json3', 'url': 'https://fixture.test/en-429'}],
                    'en-orig': [{'ext': 'json3', 'url': 'https://fixture.test/en-orig'}],
                },
            }
            body = json.dumps({'events': [{'tStartMs': 0, 'dDurationMs': 2000, 'segs': [{'utf8': 'Safe'}, {'utf8': ' factory.', 'tOffsetMs': 500}]}]})
            requested = []
            def urlopen(req, timeout=0):
                requested.append(req.full_url)
                if req.full_url.endswith('/en-orig'):
                    return io.BytesIO(body.encode())
                raise TimeoutError('429')
            with patch.object(helper.urllib.request, 'urlopen', side_effect=urlopen), patch.object(helper, 'run') as run:
                cues = helper.fetch_subtitles(job, 'https://fixture.test/video', info, Path(root))
            self.assertEqual([c['src'] for c in cues], ['Safe factory.'])
            self.assertEqual(requested, ['https://fixture.test/en-orig'])
            run.assert_not_called()

    def test_live_chat_in_subtitles_does_not_block_automatic_captions(self):
        with tempfile.TemporaryDirectory() as root:
            job = {'cancel': threading.Event()}
            info = {
                'language': 'en-US',
                'subtitles': {
                    'live_chat': [{'ext': 'json', 'url': 'https://fixture.test/live_chat.json'}],
                },
                'automatic_captions': {
                    'zh-Hans': [{'ext': 'json3', 'url': 'https://fixture.test/zh-429'}],
                    'en-orig': [{'ext': 'json3', 'url': 'https://fixture.test/en-orig'}],
                },
            }
            body = json.dumps({'events': [{'tStartMs': 0, 'dDurationMs': 2000, 'segs': [{'utf8': 'Replay'}, {'utf8': ' captions.', 'tOffsetMs': 500}]}]})
            def urlopen(req, timeout=0):
                if req.full_url.endswith('/en-orig'):
                    return io.BytesIO(body.encode())
                raise TimeoutError('unexpected url')
            with patch.object(helper.urllib.request, 'urlopen', side_effect=urlopen), patch.object(helper, 'run') as run:
                cues = helper.fetch_subtitles(job, 'https://fixture.test/video', info, Path(root))
            self.assertEqual([c['src'] for c in cues], ['Replay captions.'])
            run.assert_not_called()

    def test_failed_human_subtitles_fall_back_to_original_auto_captions(self):
        with tempfile.TemporaryDirectory() as root:
            job = {'cancel': threading.Event()}
            info = {
                'language': 'en-GB',
                'subtitles': {
                    'zh-Hans': [{'ext': 'json3', 'url': 'https://fixture.test/human-zh'}],
                },
                'automatic_captions': {
                    'en-orig': [{'ext': 'json3', 'url': 'https://fixture.test/en-orig'}],
                },
            }
            body = json.dumps({'events': [{'tStartMs': 0, 'dDurationMs': 2000, 'segs': [{'utf8': 'Fallback'}, {'utf8': ' ok.', 'tOffsetMs': 500}]}]})
            def urlopen(req, timeout=0):
                if req.full_url.endswith('/en-orig'):
                    return io.BytesIO(body.encode())
                raise TimeoutError('broken human track')
            with patch.object(helper.urllib.request, 'urlopen', side_effect=urlopen), patch.object(helper, 'downloader_args', return_value=['yt-dlp']), patch.object(helper, 'run', side_effect=RuntimeError('429')):
                cues = helper.fetch_subtitles(job, 'https://fixture.test/video', info, Path(root))
            self.assertEqual([c['src'] for c in cues], ['Fallback ok.'])

    def test_missing_language_prefers_orig_auto_caption_track(self):
        with tempfile.TemporaryDirectory() as root:
            job = {'cancel': threading.Event()}
            info = {
                'automatic_captions': {
                    'zh-Hans': [{'ext': 'json3', 'url': 'https://fixture.test/zh-429'}],
                    'en-orig': [{'ext': 'json3', 'url': 'https://fixture.test/en-orig'}],
                },
            }
            body = json.dumps({'events': [{'tStartMs': 0, 'dDurationMs': 2000, 'segs': [{'utf8': 'Auto'}, {'utf8': ' orig.', 'tOffsetMs': 500}]}]})
            def urlopen(req, timeout=0):
                if req.full_url.endswith('/en-orig'):
                    return io.BytesIO(body.encode())
                raise TimeoutError('429')
            with patch.object(helper.urllib.request, 'urlopen', side_effect=urlopen), patch.object(helper, 'run') as run:
                cues = helper.fetch_subtitles(job, 'https://fixture.test/video', info, Path(root))
            self.assertEqual([c['src'] for c in cues], ['Auto orig.'])
            run.assert_not_called()

    def test_no_tracks_avoids_repeated_metadata_lookup(self):
        with patch.object(helper, 'run') as run:
            self.assertEqual(helper.fetch_subtitles({'cancel': threading.Event()}, 'https://fixture.test', {}, Path('/unused')), [])
            run.assert_not_called()

    def test_chinese_video_without_caption_tracks_returns_empty(self):
        info = {'language': 'zh-Hans', 'subtitles': {}, 'automatic_captions': {}}
        with patch.object(helper, 'run') as run, patch.object(helper.urllib.request, 'urlopen') as urlopen:
            cues = helper.fetch_subtitles(
                {'cancel': threading.Event()},
                'https://fixture.test/zh-video',
                info,
                Path('/unused'),
            )
        self.assertEqual(cues, [])
        run.assert_not_called()
        urlopen.assert_not_called()

    def test_audio_mode_still_downloads_for_dubbing(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as cache:
            job = {'dir': root, 'cancel': threading.Event()}
            with patch.object(helper, 'CACHE_DIR', Path(cache)), patch.object(helper, 'downloader_args', return_value=['yt-dlp']), patch.object(helper, 'fetch_subtitles', return_value=[{'src': 'subtitle'}]), patch.object(helper, 'run', side_effect=[json.dumps({'duration': 5}).encode(), RuntimeError('download reached')]) as run:
                helper.extract(job, 'https://fixture.test/dub', None)
            self.assertEqual(run.call_count, 2)
            self.assertIn('download reached', job['error'])
            self.assertEqual(job['duration'], 5)
            self.assertTrue(job['subtitlesComplete'])
            self.assertEqual(job['subtitles'], [{'src': 'subtitle'}], 'subtitle readiness survives a later audio download failure')

    def test_pick_sub_track_list_prefix_matching(self):
        # Test YouTube custom suffix keys like en-j3PyPqV-e1s
        sub_dict = {'en-j3PyPqV-e1s': [{'ext': 'json3', 'url': 'https://fixture.test/custom_en'}]}
        tracks = helper.pick_sub_track_list(sub_dict)
        self.assertIsNotNone(tracks)
        self.assertEqual(tracks[0]['url'], 'https://fixture.test/custom_en')

        # Test Chinese preference over English prefix
        mixed_dict = {
            'en-j3PyPqV-e1s': [{'ext': 'json3', 'url': 'https://fixture.test/en'}],
            'zh-Hans': [{'ext': 'vtt', 'url': 'https://fixture.test/zh'}]
        }
        self.assertEqual(helper.pick_sub_track_list(mixed_dict)[0]['url'], 'https://fixture.test/zh')

    def test_cache_entry_name_is_readable(self):
        self.assertEqual(helper.cache_label('https://www.youtube.com/watch?v=abcdefghijk'), 'youtube-abcdefghijk')
        self.assertEqual(helper.cache_label('https://youtu.be/abcdefghijk'), 'youtube-abcdefghijk')
        self.assertEqual(helper.cache_label('https://x.com/someone/status/1234567890123456789'), 'x-1234567890123456789')
        self.assertEqual(
            helper.cache_label('https://video.twimg.com/amplify_video/1234567890123456789/vid/avc1/1924x1080/clip.mp4'),
            'x-1234567890123456789',
        )
        self.assertEqual(helper.cache_label('https://www.bilibili.com/video/BV1xx411c7mD'), 'bilibili-BV1xx411c7mD')
        self.assertEqual(helper.cache_label('https://www.youtube.com/shorts/abcdefghijk'), 'youtube-abcdefghijk')
        orig = helper.PART_SECONDS
        helper.PART_SECONDS = 300
        try:
            name = helper.cache_entry_name('https://www.youtube.com/watch?v=abcdefghijk')
            self.assertRegex(name, r'^youtube-abcdefghijk-p300-[0-9a-f]{8}$')
        finally:
            helper.PART_SECONDS = orig

    def test_twitter_prefers_direct_twimg_file(self):
        video_only = 'https://video.twimg.com/amplify_video/1234567890123456789/vid/avc1/1924x1080/clip.mp4?tag=29'
        tweet = 'https://x.com/someone/status/1234567890123456789'
        status = 'https://x.com/i/status/1234567890123456789'
        self.assertTrue(helper.is_twimg_url(video_only))
        self.assertEqual(helper.resolve_download_target(tweet, video_only), video_only)
        self.assertEqual(helper.resolve_download_target(video_only, video_only), video_only)
        self.assertEqual(helper.download_targets(tweet, video_only)[0], video_only)
        self.assertIn(status, helper.download_targets(tweet, video_only))
        self.assertEqual(
            helper.resolve_download_target('https://www.youtube.com/watch?v=abcdefghijk', 'https://rr1.googlevideo.com/videoplayback'),
            'https://www.youtube.com/watch?v=abcdefghijk',
        )


class SubtitleParseTest(unittest.TestCase):
    def test_rolling_vtt_keeps_only_new_text(self):
        vtt = ('WEBVTT\n\n00:00:03.200 --> 00:00:03.210\n例如，如果你使用 Chat、GPT 或\n\n'
               '00:00:03.210 --> 00:00:04.959\n例如，如果你使用 Chat、GPT 或\n类似的模型，它们的\n\n'
               '00:00:04.959 --> 00:00:04.969\n类似的模型，它们的\n\n'
               '00:00:04.969 --> 00:00:07.080\n类似的模型，它们的\n架构从未公开\n')
        cues = helper.parse_vtt_srt_cues(vtt)
        self.assertEqual([c['src'] for c in cues], ['例如，如果你使用 Chat、GPT 或 类似的模型，它们的', '架构从未公开'])
        self.assertTrue(all(c['end'] - c['start'] >= 0.05 for c in cues))

    def test_rolling_json3_window_is_deduplicated(self):
        events = [
            {'tStartMs': 2270, 'dDurationMs': 10, 'segs': [{'utf8': '大家好，最近我做了一个'}]},
            {'tStartMs': 2280, 'dDurationMs': 1950, 'segs': [{'utf8': '大家好，最近我做了一个\n关于大型语言模型的30分钟演讲，'}]},
            {'tStartMs': 4230, 'dDurationMs': 10, 'segs': [{'utf8': '关于大型语言模型的30分钟演讲，'}]},
            {'tStartMs': 4240, 'dDurationMs': 2150, 'segs': [{'utf8': '关于大型语言模型的30分钟演讲，\n算是入门介绍。'}]},
            {'tStartMs': 6390, 'dDurationMs': 10, 'segs': [{'utf8': '算是入门介绍。'}]},
            {'tStartMs': 6400, 'dDurationMs': 2070, 'segs': [{'utf8': '算是入门介绍。\n可惜的是，那次演讲没有录制下来。'}]},
        ]
        text = ''.join(c['src'] for c in helper.parse_json3_cues({'events': events})).replace(' ', '')
        self.assertEqual(text, '大家好，最近我做了一个关于大型语言模型的30分钟演讲，算是入门介绍。可惜的是，那次演讲没有录制下来。')

    def test_punctuation_only_token_joins_previous_cue(self):
        segs = [{'utf8': w, 'tOffsetMs': i * 300} for i, w in enumerate(['我', '给', '它', '一个', '序列', '的', '开头', '，', '它', '用', '结果', '完成', '序列'])]
        events = [{'tStartMs': 0, 'dDurationMs': 4000, 'segs': segs}, {'tStartMs': 4200, 'dDurationMs': 800, 'segs': [{'utf8': '。'}, {'utf8': '好', 'tOffsetMs': 400}]}]
        cues = helper.parse_json3_cues({'events': events})
        self.assertTrue(all(any(ch.isalnum() for ch in c['src']) for c in cues), cues)

    def test_cjk_json3_lines_split_by_punctuation_and_duration(self):
        events = [{'tStartMs': i * 4000, 'dDurationMs': 4000, 'segs': [{'utf8': f'第{i}行内容，没有英文句号' + ('。' if i % 3 == 2 else '')}]}
                  for i in range(15)]
        cues = helper.parse_json3_cues({'events': events})
        self.assertGreaterEqual(len(cues), 5)
        self.assertTrue(all(c['end'] - c['start'] <= 16 for c in cues))


class MediaHelperRestartTest(unittest.TestCase):
    def test_cookies_configured_hides_env_values(self):
        secret_file = '/tmp/pagelens-secret-cookies.txt'
        secret_browser = 'chrome-canary-secret'
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('PAGELENS_COOKIES_FILE', None)
            os.environ.pop('PAGELENS_COOKIES_FROM_BROWSER', None)
            payload = helper.health_payload()
            self.assertIs(payload['cookiesConfigured'], False)
        with patch.dict(os.environ, {'PAGELENS_COOKIES_FILE': '   ', 'PAGELENS_COOKIES_FROM_BROWSER': '\n'}):
            self.assertIs(helper.health_payload()['cookiesConfigured'], False)
        with patch.dict(os.environ, {'PAGELENS_COOKIES_FROM_BROWSER': secret_browser, 'PAGELENS_COOKIES_FILE': ''}):
            payload = helper.health_payload()
            encoded = json.dumps(payload)
            self.assertIs(payload['cookiesConfigured'], True)
            self.assertNotIn(secret_browser, encoded)
            self.assertNotIn('canary', encoded)
        with patch.dict(os.environ, {'PAGELENS_COOKIES_FILE': secret_file, 'PAGELENS_COOKIES_FROM_BROWSER': '   '}):
            payload = helper.health_payload()
            encoded = json.dumps(payload)
            self.assertIs(payload['cookiesConfigured'], True)
            self.assertNotIn(secret_file, encoded)
            self.assertNotIn('pagelens-secret', encoded)

    def test_login_error_points_at_restart_without_leaking_url(self):
        secret = 'https://www.youtube.com/watch?v=LEAKEDID12345'
        secret_cookie = '/Users/someone/secret-cookies.txt'

        class FakeProc:
            def __init__(self, stderr):
                self.returncode = 1
                self.pid = 4242
                self._stderr = stderr

            def communicate(self, timeout=None):
                return b'', self._stderr

        cases = (
            f'ERROR: Sign in to confirm you are not a bot: {secret} cookies={secret_cookie}'.encode(),
            f'Please login at {secret} using {secret_cookie}'.encode(),
        )
        for stderr in cases:
            job = {'cancel': threading.Event(), 'process': None}
            with patch.object(helper.subprocess, 'Popen', return_value=FakeProc(stderr)):
                with self.assertRaises(RuntimeError) as caught:
                    helper.run(job, ['yt-dlp', '--', secret])
            message = str(caught.exception)
            self.assertIn('--restart', message)
            self.assertIn('PAGELENS_COOKIES_FROM_BROWSER=chrome', message)
            self.assertIn('PAGELENS_COOKIES_FILE=cookies.txt', message)
            self.assertNotIn(secret, message)
            self.assertNotIn('LEAKEDID12345', message)
            self.assertNotIn('youtube.com', message)
            self.assertNotIn(secret_cookie, message)
            self.assertNotIn('http', message.lower())

    def _failed_run(self, stderr, args=None):
        class FakeProc:
            returncode = 1
            pid = 4242

            def communicate(self, timeout=None):
                payload = stderr if isinstance(stderr, bytes) else stderr.encode()
                return b'', payload

        job = {'cancel': threading.Event(), 'process': None}
        command = args or ['yt-dlp', '--', 'https://www.youtube.com/watch?v=LEAKEDID12345']
        with patch.object(helper.subprocess, 'Popen', return_value=FakeProc()), patch.object(helper, 'log_event') as log:
            with self.assertRaises(RuntimeError) as caught:
                helper.run(job, command)
        return str(caught.exception), log.call_args.args[0]

    def _assert_no_pii(self, message, event, *leaks):
        blob = message + json.dumps(event, ensure_ascii=False)
        for leak in leaks:
            self.assertNotIn(leak, blob)
        self.assertNotIn('detail', event)
        self.assertNotIn('http', message.lower())

    def test_cookie_extract_errors_classify_without_leaking_pii(self):
        secret_url = 'https://www.youtube.com/watch?v=LEAKEDID12345'
        secret_path = '/Users/someone/Library/Application Support/Google/Chrome/Default/Cookies'
        cases = (
            f'ERROR: Could not copy Chrome cookie database from {secret_path} {secret_url}',
            f'ERROR: Could not find Firefox cookies database in "{secret_path}"',
            f'ERROR: Failed to load cookies from "{secret_path}" {secret_url}',
            f'ERROR: cookie database is locked: {secret_path}',
            f'ERROR: macOS Keychain access denied for Chrome {secret_url}',
            f'ERROR: cannot decrypt Chrome Safe Storage at {secret_path}',
            f'ERROR: failed to decrypt cookies with DPAPI {secret_path}',
            f'ERROR: {secret_path} does not look like a Netscape format cookies file',
            'ERROR: unsupported browser specified for cookies: "chrome"',
        )
        leaks = (
            secret_url, 'LEAKEDID12345', 'youtube.com', secret_path, '/Users/someone',
            'Chrome', 'Firefox', 'chrome', 'firefox',
        )
        expected = (
            '读取浏览器登录态（Cookies）失败。请确认终端有权访问浏览器钥匙串或 Cookie 数据库，'
            '或改用 PAGELENS_COOKIES_FILE=cookies.txt 后在本仓库根目录用 --restart 重启媒体服务。'
        )
        for stderr in cases:
            message, event = self._failed_run(stderr)
            self.assertEqual(event['event'], 'media.command-error')
            self.assertEqual(event['errorClass'], 'cookies')
            self.assertEqual(message, expected)
            self._assert_no_pii(message, event, *leaks)

    def test_bot_check_with_cookies_from_browser_stays_login(self):
        stderr = 'Sign in to confirm you are not a bot. Use --cookies-from-browser chrome'
        message, event = self._failed_run(stderr)
        self.assertEqual(event['errorClass'], 'login')
        self.assertNotEqual(event['errorClass'], 'cookies')
        self.assertIn('--restart', message)
        self.assertNotIn('detail', event)

    def test_youtube_reload_error_classifies_without_leaking_id(self):
        secret_url = 'https://www.youtube.com/watch?v=LEAKEDID12345'
        stderr = f'ERROR: [youtube] LEAKEDID12345: The page needs to be reloaded. {secret_url}'
        message, event = self._failed_run(stderr)
        expected = (
            'YouTube 要求刷新页面校验，请更新 yt-dlp 及 yt-dlp-ejs 后重试；'
            '若已启用浏览器 Cookies，请确认运行的是本仓库最新媒体服务（--restart）。'
        )
        self.assertEqual(event['errorClass'], 'reload')
        self.assertEqual(message, expected)
        self._assert_no_pii(message, event, secret_url, 'LEAKEDID12345', 'youtube.com')
        exact, exact_event = self._failed_run('ERROR: [youtube] id: The page needs to be reloaded.')
        self.assertEqual(exact_event['errorClass'], 'reload')
        self.assertEqual(exact, expected)

    def test_command_error_classes_are_tagged(self):
        cases = (
            ('ERROR: unable to download video data: HTTP Error 403: Forbidden', 'http_403', 'HTTP 403'),
            ('ERROR: Sign in to confirm your age', 'login', '--restart'),
            ('ERROR: nsig extraction failed; javascript challenge required', 'js_challenge', 'JavaScript'),
            ('yt_dlp.networking.exceptions.CertificateVerifyError: [SSL: CERTIFICATE_VERIFY_FAILED]', 'tls', 'HTTPS 证书校验失败'),
            ("ERROR: Unknown encoder 'libwebp'", 'libwebp', 'libwebp'),
            ('ERROR: Unsupported URL or extractor failed', 'other', '媒体提取失败'),
        )
        for stderr, error_class, needle in cases:
            message, event = self._failed_run(stderr)
            self.assertEqual(event['event'], 'media.command-error')
            self.assertEqual(event['errorClass'], error_class, stderr)
            self.assertIn(needle, message)
            self.assertNotIn('detail', event)

        job = {'cancel': threading.Event(), 'process': None}
        with patch.object(helper.subprocess, 'Popen') as popen, patch.object(helper, 'log_event') as log:
            proc = popen.return_value
            proc.returncode = 1
            proc.communicate.return_value = (b'', b'RuntimeError: speaker model missing')
            with self.assertRaisesRegex(RuntimeError, '说话人分析失败'):
                helper.run(job, [sys.executable, 'audio_analysis.py'])
        event = log.call_args.args[0]
        self.assertEqual(event['errorClass'], 'analysis')
        self.assertIn('detail', event)

    def test_restart_cli_is_advertised(self):
        proc = subprocess.run(
            [sys.executable, str(Path(helper.__file__)), '--help'],
            capture_output=True, text=True, timeout=10, check=False,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn('--restart', proc.stdout)

    def test_restart_skips_shutdown_unless_probe_matches_service(self):
        unused = 54321
        self.assertNotEqual(unused, 18789)
        self.assertNotEqual(unused, helper.DEFAULT_PORT)
        with patch.object(helper, 'probe', return_value=False) as probed, \
                patch.object(helper.urllib.request, 'urlopen') as urlopen, \
                patch.object(helper, 'ensure', return_value=0) as ensured:
            self.assertEqual(helper.restart(unused), 0)
        probed.assert_called_once_with(unused)
        urlopen.assert_not_called()
        ensured.assert_called_once_with(unused)

    def _ephemeral_server(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), helper.Handler)
        port = server.server_port
        self.assertNotEqual(port, 18789)
        self.assertNotEqual(port, helper.DEFAULT_PORT)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, thread, port

    def _stop_server(self, server):
        try:
            server.shutdown()
        except Exception:
            pass
        try:
            server.server_close()
        except Exception:
            pass

    def test_shutdown_rejects_foreign_origin_and_stops_loopback(self):
        server, thread, port = self._ephemeral_server()
        root = tempfile.mkdtemp(prefix='pagelens-media-shutdown-')
        job = {'id': 'shutdown-test', 'dir': root, 'cancel': threading.Event(), 'process': None}
        with helper.LOCK:
            previous = dict(helper.JOBS)
            helper.JOBS.clear()
            helper.JOBS[job['id']] = job
        try:
            self.assertTrue(helper.probe(port))
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
            conn.request('POST', '/shutdown', headers={'Origin': 'https://evil.example'})
            denied = conn.getresponse()
            self.assertEqual(denied.status, 403)
            denied.read()
            self.assertTrue(helper.probe(port))
            self.assertFalse(job['cancel'].is_set())
            conn.request('POST', '/shutdown', body=b'{}', headers={
                'Origin': 'null',
                'Content-Type': 'application/json',
            })
            opaque = conn.getresponse()
            self.assertEqual(opaque.status, 403)
            opaque.read()
            self.assertFalse(job['cancel'].is_set())
            conn.request('POST', '/shutdown', body=b'{}', headers={'Content-Type': 'text/plain'})
            bare = conn.getresponse()
            self.assertEqual(bare.status, 403)
            bare.read()
            self.assertTrue(helper.probe(port))
            self.assertFalse(job['cancel'].is_set())
            conn.request('POST', '/shutdown', body=b'{}', headers={'Content-Type': 'application/json'})
            stopped = conn.getresponse()
            self.assertEqual(stopped.status, 200)
            self.assertEqual(json.loads(stopped.read().decode()), {'ok': True})
            conn.close()
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and (thread.is_alive() or helper.probe(port)):
                time.sleep(0.05)
            thread.join(timeout=1)
            self.assertFalse(thread.is_alive())
            self.assertFalse(helper.probe(port))
            self.assertNotIn(job['id'], helper.JOBS)
            self.assertTrue(job['cancel'].is_set())
        finally:
            with helper.LOCK:
                helper.JOBS.clear()
                helper.JOBS.update(previous)
            self._stop_server(server)

    def test_restart_stops_old_helper_and_starts_new_one(self):
        server, thread, port = self._ephemeral_server()
        restarted = []

        def fake_spawn(spawn_port):
            spawn_port = int(spawn_port)
            self.assertEqual(spawn_port, port)
            self.assertNotEqual(spawn_port, 18789)
            self.assertFalse(helper.probe(spawn_port))
            new_server = ThreadingHTTPServer(('127.0.0.1', spawn_port), helper.Handler)
            threading.Thread(target=new_server.serve_forever, daemon=True).start()
            restarted.append(new_server)

        try:
            self.assertTrue(helper.probe(port))
            with patch.object(helper, 'spawn_detached', side_effect=fake_spawn), patch('sys.stdout', new_callable=io.StringIO):
                self.assertEqual(helper.restart(port), 0)
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())
            self.assertEqual(len(restarted), 1)
            self.assertIsNot(restarted[0], server)
            self.assertTrue(helper.probe(port))
        finally:
            for item in restarted:
                self._stop_server(item)
            self._stop_server(server)


def tiny_jpeg(width, height):
    # Baseline SOF0 is enough for the pure-Python size parser.
    segment = bytes([8]) + height.to_bytes(2, 'big') + width.to_bytes(2, 'big') + bytes([1, 1, 0x11, 0])
    return b'\xff\xd8\xff\xc0' + (len(segment) + 2).to_bytes(2, 'big') + segment + b'\xff\xd9'


def tiny_webp(width, height):
    payload = bytes(4) + (width - 1).to_bytes(3, 'little') + (height - 1).to_bytes(3, 'little')
    chunk = b'VP8X' + len(payload).to_bytes(4, 'little') + payload
    body = b'WEBP' + chunk
    return b'RIFF' + len(body).to_bytes(4, 'little') + body


class FrameTest(unittest.TestCase):
    def http_api(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), helper.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)
        return server, thread, conn

    def stop_http(self, server, thread, conn):
        try:
            conn.close()
        except Exception:
            pass
        try:
            server.shutdown()
            server.server_close()
        except Exception:
            pass
        thread.join(timeout=2)

    def post_json(self, conn, payload):
        body = json.dumps(payload).encode()
        conn.request('POST', '/jobs', body=body, headers={'Content-Type': 'application/json'})
        response = conn.getresponse()
        raw = response.read()
        data = json.loads(raw.decode()) if raw else {}
        return response.status, data

    def test_health_payload_advertises_frames(self):
        payload = helper.health_payload()
        self.assertIs(payload['frames'], True)
        self.assertEqual(payload['framesVersion'], 2)
        self.assertEqual(payload['version'], 5)
        self.assertIs(payload['audioAnalysis'], True)
        server, thread, conn = self.http_api()
        try:
            conn.request('GET', '/health')
            response = conn.getresponse()
            body = json.loads(response.read().decode())
            self.assertEqual(response.status, 200)
            self.assertIs(body['frames'], True)
            self.assertEqual(body['framesVersion'], 2)
        finally:
            self.stop_http(server, thread, conn)

    def test_frames_post_rejects_bad_timestamps_and_format(self):
        server, thread, conn = self.http_api()
        page = 'https://example.test/watch'
        try:
            with helper.LOCK:
                previous = dict(helper.JOBS)
                helper.JOBS.clear()
            self.assertEqual(self.post_json(conn, {'url': page, 'purpose': 'nope'})[0], 400)
            self.assertEqual(self.post_json(conn, {'url': page, 'purpose': 'frames'})[0], 400)
            for timestamps in ([], [-0.01], ['soon'], [True], [float('nan')], list(range(37))):
                status, _ = self.post_json(conn, {'url': page, 'purpose': 'frames', 'timestamps': timestamps})
                self.assertEqual(status, 400, timestamps)
            self.assertEqual(self.post_json(conn, {'url': page, 'purpose': 'frames', 'timestamps': [0], 'format': 'png'})[0], 400)
            self.assertEqual(self.post_json(conn, {'url': page, 'purpose': 'frames', 'timestamps': [0], 'format': 'jpg'})[0], 400)
            self.assertEqual(self.post_json(conn, {'url': page, 'purpose': 'frames', 'timestamps': [0], 'width': 'wide'})[0], 400)
            self.assertEqual(helper.JOBS, {})
        finally:
            with helper.LOCK:
                helper.JOBS.clear()
                helper.JOBS.update(previous)
            self.stop_http(server, thread, conn)

    def test_frames_post_clamps_dedups_and_defaults(self):
        server, thread, conn = self.http_api()
        seen = {'calls': []}

        def capture(job, url, media_url, timestamps, width, quality, fmt):
            seen['calls'].append((url, media_url, list(timestamps), width, quality, fmt))
            job['status'] = 'ready'

        def wait_calls(count):
            deadline = time.monotonic() + 2
            while len(seen['calls']) < count and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(len(seen['calls']), count)

        try:
            with helper.LOCK:
                previous = dict(helper.JOBS)
                helper.JOBS.clear()
            with patch.object(helper, 'extract_frames', side_effect=capture):
                status, created = self.post_json(conn, {
                    'url': 'https://example.test/watch',
                    'mediaUrl': 'https://cdn.example/file.mp4',
                    'purpose': 'frames',
                    'timestamps': [2, 1, 2, 1.0004],
                    'width': 10,
                    'quality': 99,
                    'format': 'JPEG',
                })
                self.assertEqual(status, 202)
                wait_calls(1)
                self.assertEqual(seen['calls'][0][0], 'https://example.test/watch')
                self.assertEqual(seen['calls'][0][1], 'https://cdn.example/file.mp4')
                self.assertEqual(seen['calls'][0][2], [2.0, 1.0])
                self.assertEqual(seen['calls'][0][3:], (320, 95, 'jpeg'))
                conn.request('GET', f"/jobs/{created['id']}")
                body = json.loads(conn.getresponse().read().decode())
                self.assertEqual(body['framesProgress'], {'completed': 0, 'total': 2})
                status, _ = self.post_json(conn, {'url': 'https://example.test/watch', 'purpose': 'frames', 'timestamps': [0]})
                self.assertEqual(status, 202)
                wait_calls(2)
                self.assertEqual(seen['calls'][1][2:], ([0.0], 1280, 82, 'webp'))
        finally:
            release_jobs = []
            with helper.LOCK:
                release_jobs = list(helper.JOBS.values())
                helper.JOBS.clear()
                helper.JOBS.update(previous)
            for job in release_jobs:
                helper.cancel(job)
            self.stop_http(server, thread, conn)

    def test_build_frame_ffmpeg_args_strips_secrets_and_seeks_first(self):
        webp = helper.build_frame_ffmpeg_args(
            'https://cdn.example/v.mp4',
            '/tmp/frame-00000.webp',
            1.25,
            1280,
            82,
            'webp',
            headers={
                'User-Agent': 'PageLens',
                'Referer': 'https://watch.example/v',
                'Cookie': 'session=secret',
                'Set-Cookie': 'a=b',
                'Authorization': 'Bearer secret',
                'Accept': 'video/mp4',
            },
        )
        self.assertEqual(Path(webp[0]).name, 'ffmpeg')
        self.assertLess(webp.index('-ss'), webp.index('-i'))
        self.assertEqual(webp[webp.index('-ss') + 1], '1.250')
        self.assertEqual(webp[webp.index('-i') + 1], 'https://cdn.example/v.mp4')
        self.assertIn('-frames:v', webp)
        self.assertEqual(webp[webp.index('-vf') + 1], "scale='min(1280,iw)':-2")
        self.assertEqual(webp[webp.index('-c:v') + 1], 'libwebp')
        self.assertEqual(webp[webp.index('-quality') + 1], '82')
        self.assertTrue(webp[-1].endswith('frame-00000.webp'))
        blob = '\n'.join(str(part) for part in webp)
        for token in ('Cookie', 'cookie', 'Set-Cookie', 'Authorization', 'Bearer', 'session=secret', 'Accept:'):
            self.assertNotIn(token, blob)
        self.assertIn('User-Agent: PageLens', blob)
        self.assertIn('Referer: https://watch.example/v', blob)

        jpeg = helper.build_frame_ffmpeg_args('/tmp/v.mp4', '/tmp/frame-00000.jpg', 0, 100, 99, 'jpeg', headers={'Cookie': 'nope'})
        self.assertLess(jpeg.index('-ss'), jpeg.index('-i'))
        self.assertEqual(jpeg[jpeg.index('-vf') + 1], "scale='min(320,iw)':-2")
        self.assertEqual(jpeg[jpeg.index('-q:v') + 1], str(helper.jpeg_qscale(95)))
        self.assertNotIn('-headers', jpeg)
        self.assertNotIn('libwebp', jpeg)

        sneaky = helper.build_frame_ffmpeg_args('https://cdn.example/v.mp4', 'frame.webp', 0, 1280, 82, 'webp', headers={'User-Agent': 'hi\r\nCookie: secret'})
        self.assertNotIn('-headers', sneaky)
        self.assertNotIn('secret', '\n'.join(sneaky))

    def test_select_video_stream_url_prefers_progressive_mp4(self):
        info = {
            'formats': [
                {'url': 'https://cdn.example/master.m3u8', 'ext': 'mp4', 'protocol': 'm3u8_native', 'vcodec': 'avc1', 'height': 1080, 'tbr': 9000},
                {'url': 'https://cdn.example/1440.mp4', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1', 'height': 1440, 'tbr': 8000},
                {'url': 'https://cdn.example/1080.webm', 'ext': 'webm', 'protocol': 'https', 'vcodec': 'vp9', 'height': 1080, 'tbr': 2500},
                {'url': 'https://cdn.example/1080.mp4', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1', 'height': 1080, 'tbr': 2500},
                {'url': 'https://cdn.example/480.mp4', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1', 'height': 480, 'tbr': 400},
                {'url': 'https://cdn.example/audio.m4a', 'ext': 'm4a', 'protocol': 'https', 'vcodec': 'none', 'height': 0},
            ],
            'url': 'https://cdn.example/fallback.m3u8',
        }
        self.assertEqual(helper.select_video_stream_url(info), 'https://cdn.example/1080.mp4')
        self.assertEqual(helper.select_video_stream_url(info, max_height=720), 'https://cdn.example/480.mp4')
        manifest_only = {
            'formats': [{'url': 'https://cdn.example/a.m3u8', 'ext': 'mp4', 'protocol': 'm3u8', 'vcodec': 'avc1', 'height': 720}],
            'url': 'https://cdn.example/fallback.m3u8',
        }
        self.assertEqual(helper.select_video_stream_url(manifest_only), 'https://cdn.example/fallback.m3u8')
        self.assertFalse(helper.is_direct_http_media(manifest_only['url']))
        self.assertIsNone(helper.select_video_stream_url({}))

    def test_image_headers_report_size(self):
        self.assertEqual(helper.parse_image_size(tiny_jpeg(320, 180)), (320, 180))
        self.assertEqual(helper.parse_image_size(tiny_webp(640, 360)), (640, 360))
        self.assertIsNone(helper.parse_image_size(b'not an image'))

    def _run_frames(self, info, timestamps, fake_run, fmt='webp'):
        with tempfile.TemporaryDirectory() as root:
            job = {
                'id': 'frames-unit',
                'purpose': 'frames',
                'status': 'extracting',
                'dir': root,
                'cancel': threading.Event(),
                'process': None,
            }
            with patch.object(helper, 'probe_media', return_value=info), \
                    patch.object(helper, 'downloader_args', return_value=['yt-dlp']), \
                    patch.object(helper, 'run', side_effect=fake_run):
                helper.extract_frames(job, 'https://example.test/watch', 'https://cdn.example/ignored.mp4', timestamps, 1280, 82, fmt)
            names = sorted(path.name for path in Path(root).iterdir())
            return job, names

    def test_extract_frames_direct_stream_clamps_and_continues(self):
        info = {
            'duration': 10,
            'formats': [
                {'url': 'https://cdn.example/master.m3u8', 'ext': 'mp4', 'protocol': 'm3u8_native', 'vcodec': 'avc1', 'height': 1080},
                {'url': 'https://cdn.example/1080.mp4', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1', 'height': 1080, 'tbr': 2500,
                 'http_headers': {'User-Agent': 'PageLensTest', 'Referer': 'https://watch.example/v', 'Accept': '*/*'}},
                {'url': 'https://cdn.example/720.mp4', 'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1', 'height': 720},
            ],
            'url': 'https://cdn.example/fallback.m3u8',
        }
        calls = []

        def fake_run(job, args):
            calls.append(list(args))
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                raise AssertionError('direct stream should not download')
            src = args[args.index('-i') + 1]
            self.assertEqual(src, 'https://cdn.example/1080.mp4')
            blob = '\n'.join(str(part) for part in args)
            self.assertLess(args.index('-ss'), args.index('-i'))
            self.assertIn("scale='min(1280,iw)':-2", args)
            self.assertNotIn('Cookie', blob)
            self.assertNotIn('Authorization', blob)
            self.assertIn('User-Agent: PageLensTest', blob)
            self.assertIn('Referer: https://watch.example/v', blob)
            self.assertNotIn('Accept:', blob)
            if args[args.index('-ss') + 1] == '1.500':
                raise RuntimeError('first frame failed https://cdn.example/secret-token')
            Path(args[-1]).write_bytes(tiny_webp(320, 180))
            return b''

        job, names = self._run_frames(info, [1.5, 50], fake_run)
        self.assertEqual(job['status'], 'ready', job.get('error'))
        self.assertEqual(job['duration'], 10)
        self.assertEqual(len(calls), 2)
        self.assertFalse(any(name.startswith('frames-source') for name in names))
        self.assertFalse(job['frames'][0]['ok'])
        self.assertNotIn('secret-token', job['frames'][0]['error'])
        self.assertIn('[redacted]', job['frames'][0]['error'])
        self.assertEqual(job['frames'][0]['requestedSec'], 1.5)
        frame = job['frames'][1]
        self.assertTrue(frame['ok'])
        self.assertEqual(frame['index'], 1)
        self.assertEqual(frame['requestedSec'], 50)
        self.assertEqual(frame['actualSec'], 9.9)
        self.assertEqual(frame['width'], 320)
        self.assertEqual(frame['height'], 180)
        self.assertEqual(frame['mime'], 'image/webp')
        self.assertGreater(frame['bytes'], 0)
        self.assertEqual(job['framesProgress'], {'completed': 2, 'total': 2})
        self.assertIn('frame-00001.webp', names)
        self.assertNotIn('frame-00000.webp', names)

    def test_extract_frames_falls_back_after_direct_failures_and_deletes_source(self):
        info = {
            'duration': 30,
            'formats': [{
                'url': 'https://cdn.example/720.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 720,
                'http_headers': {'User-Agent': 'PageLensTest'},
            }],
        }
        downloads = []

        def fake_run(job, args):
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                downloads.append(list(args))
                self.assertEqual(args[0], 'yt-dlp')
                self.assertIn('--', args)
                self.assertTrue(args[-1].startswith('https://'))
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'video')
                return b''
            src = args[args.index('-i') + 1]
            blob = '\n'.join(str(part) for part in args)
            self.assertNotIn('Cookie', blob)
            self.assertNotIn('Authorization', blob)
            if str(src).startswith('http'):
                raise RuntimeError('range failed')
            self.assertTrue(str(src).endswith('frames-source.mp4'))
            Path(args[-1]).write_bytes(tiny_webp(200, 100))
            return b''

        job, names = self._run_frames(info, [1, 2, 3, 4], fake_run)
        self.assertEqual(len(downloads), 1)
        self.assertEqual([item['ok'] for item in job['frames']], [False, False, True, True])
        self.assertEqual([item['index'] for item in job['frames']], [0, 1, 2, 3])
        self.assertEqual(job['status'], 'ready', job.get('error'))
        self.assertEqual(job['framesProgress'], {'completed': 4, 'total': 4})
        self.assertFalse(any(name.startswith('frames-source') for name in names))
        self.assertIn('frame-00002.webp', names)
        self.assertIn('frame-00003.webp', names)
        self.assertNotIn('frame-00000.webp', names)

    def test_extract_frames_small_job_falls_back_to_download(self):
        info = {
            'duration': 30,
            'formats': [{
                'url': 'https://cdn.example/720.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 720,
            }],
        }
        downloads = []

        def fake_run(job, args):
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                downloads.append(list(args))
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'video')
                return b''
            src = args[args.index('-i') + 1]
            if str(src).startswith('http'):
                raise RuntimeError('range failed')
            Path(args[-1]).write_bytes(tiny_webp(80, 40))
            return b''

        single, _names = self._run_frames(info, [4], fake_run)
        self.assertEqual(len(downloads), 1)
        self.assertEqual(single['status'], 'ready', single.get('error'))
        self.assertEqual([item['ok'] for item in single['frames']], [True])
        self.assertEqual(single['frames'][0]['requestedSec'], 4)

        downloads.clear()
        pair, _pair_names = self._run_frames(info, [4, 8], fake_run)
        self.assertEqual(len(downloads), 1)
        self.assertEqual([item['ok'] for item in pair['frames']], [False, True])
        self.assertEqual(pair['status'], 'ready', pair.get('error'))

    def test_extract_frames_downloads_when_stream_needs_cookies_or_is_not_direct(self):
        info = {
            'duration': 8,
            'formats': [{
                'url': 'https://cdn.example/720.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 720,
                'http_headers': {'Cookie': 'session=super-secret', 'Authorization': 'Bearer super-secret', 'User-Agent': 'PageLensTest'},
            }],
            'url': 'https://cdn.example/720.mp4',
        }
        seen_inputs = []

        def fake_run(job, args):
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'video')
                return b''
            src = args[args.index('-i') + 1]
            seen_inputs.append(src)
            blob = '\n'.join(str(part) for part in args)
            self.assertNotIn('Cookie', blob)
            self.assertNotIn('super-secret', blob)
            self.assertNotIn('Authorization', blob)
            self.assertNotIn('Bearer', blob)
            Path(args[-1]).write_bytes(tiny_webp(16, 16))
            return b''

        job, names = self._run_frames(info, [0.25, 1], fake_run)
        self.assertEqual(job['status'], 'ready', job.get('error'))
        self.assertTrue(all(item['ok'] for item in job['frames']))
        self.assertTrue(all(not str(src).startswith('http') for src in seen_inputs))
        self.assertFalse(any(name.startswith('frames-source') for name in names))

        manifest = {'duration': 5, 'formats': [{'url': 'https://cdn.example/a.m3u8', 'ext': 'mp4', 'protocol': 'm3u8', 'vcodec': 'avc1', 'height': 1080}], 'url': 'https://cdn.example/a.m3u8'}
        seen_inputs.clear()
        job, _root = self._run_frames(manifest, [0], fake_run)
        self.assertEqual(job['status'], 'ready', job.get('error'))
        self.assertEqual(len(seen_inputs), 1)
        self.assertFalse(str(seen_inputs[0]).startswith('http'))

    def test_get_frame_serves_webp_while_running_and_jpeg_when_ready(self):
        root = tempfile.mkdtemp(prefix='pagelens-media-frame-')
        webp = tiny_webp(320, 180)
        jpeg = tiny_jpeg(160, 90)
        try:
            (Path(root) / 'frame-00000.webp').write_bytes(webp)
            (Path(root) / 'frame-00001.jpg').write_bytes(jpeg)
            job = {
                'id': 'frame-job',
                'status': 'extracting',
                'dir': root,
                'frameExt': 'webp',
                'frames': [{'index': 0, 'ok': True, 'mime': 'image/webp'}],
                'framesProgress': {'completed': 1, 'total': 2},
            }
            audio = {'id': 'audio-job', 'status': 'ready', 'dir': root, 'parts': [], 'duration': 1}
            server, thread, conn = self.http_api()
            try:
                with patch.dict(helper.JOBS, {'frame-job': job, 'audio-job': audio}):
                    conn.request('GET', '/jobs/frame-job')
                    described = json.loads(conn.getresponse().read().decode())
                    self.assertEqual(described['status'], 'extracting')
                    self.assertEqual(described['framesProgress']['completed'], 1)
                    self.assertTrue(described['frames'][0]['ok'])
                    conn.request('GET', '/jobs/audio-job')
                    audio_body = json.loads(conn.getresponse().read().decode())
                    self.assertNotIn('frames', audio_body)
                    self.assertNotIn('framesProgress', audio_body)
                    conn.request('GET', '/jobs/frame-job/frame/0')
                    image = conn.getresponse()
                    self.assertEqual(image.status, 200)
                    self.assertEqual(image.getheader('Content-Type'), 'image/webp')
                    self.assertEqual(image.read(), webp)
                    conn.request('GET', '/jobs/frame-job/frame/1')
                    missing = conn.getresponse()
                    self.assertEqual(missing.status, 404)
                    missing.read()
                    job['status'] = 'ready'
                    conn.request('GET', '/jobs/frame-job/frame/0')
                    ready = conn.getresponse()
                    self.assertEqual(ready.status, 200)
                    ready.read()
                    job['frames'] = [{'index': 0, 'ok': False, 'error': 'failed'}]
                    conn.request('GET', '/jobs/frame-job/frame/0')
                    hidden = conn.getresponse()
                    self.assertEqual(hidden.status, 404)
                    hidden.read()
                    job['status'] = 'ready'
                    job['frameExt'] = 'jpg'
                    job['frames'] = [{'index': 1, 'ok': True, 'mime': 'image/jpeg'}]
                    conn.request('GET', '/jobs/frame-job/frame/1')
                    jpg = conn.getresponse()
                    self.assertEqual(jpg.status, 200)
                    self.assertEqual(jpg.getheader('Content-Type'), 'image/jpeg')
                    self.assertEqual(jpg.read(), jpeg)
                    job['status'] = 'error'
                    conn.request('GET', '/jobs/frame-job/frame/1')
                    errored = conn.getresponse()
                    self.assertEqual(errored.status, 404)
                    errored.read()
            finally:
                self.stop_http(server, thread, conn)
        finally:
            shutil.rmtree(root, ignore_errors=True)

    def test_frames_do_not_consume_audio_slots(self):
        release = threading.Event()
        done = []

        def block(job, *args, **kwargs):
            release.wait(timeout=3)
            job['status'] = 'ready'
            done.append(job['id'])

        server, thread, conn = self.http_api()
        try:
            with helper.LOCK:
                previous = dict(helper.JOBS)
                helper.JOBS.clear()
            with patch.object(helper, 'extract', side_effect=block), patch.object(helper, 'extract_frames', side_effect=block):
                audio = {'url': 'https://example.test/audio.mp4'}
                frames = {'url': 'https://example.test/video.mp4', 'purpose': 'frames', 'timestamps': [0, 1.5]}
                first_audio, _ = self.post_json(conn, audio)
                first_frames, created = self.post_json(conn, frames)
                second_frames, _ = self.post_json(conn, frames)
                third_frames, _ = self.post_json(conn, frames)
                second_audio, _ = self.post_json(conn, audio)
                third_audio, _ = self.post_json(conn, audio)
                self.assertEqual([first_audio, first_frames, second_frames, third_frames, second_audio, third_audio], [202, 202, 202, 429, 202, 429])
                conn.request('GET', f"/jobs/{created['id']}/frame/0")
                early = conn.getresponse()
                self.assertEqual(early.status, 404)
                early.read()
                release.set()
                deadline = time.monotonic() + 3
                while len(done) < 4 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(len(done), 4)
        finally:
            release.set()
            with helper.LOCK:
                jobs = list(helper.JOBS.values())
                helper.JOBS.clear()
                helper.JOBS.update(previous)
            for job in jobs:
                helper.cancel(job)
            self.stop_http(server, thread, conn)

    def test_cancel_and_delete_remove_frame_files(self):
        parent = tempfile.mkdtemp(prefix='pagelens-media-cancel-')
        job_dir = Path(parent) / 'job'
        job_dir.mkdir()
        (job_dir / 'frame-00000.webp').write_bytes(tiny_webp(8, 8))
        job = {'id': 'cancel-frames', 'dir': str(job_dir), 'cancel': threading.Event(), 'process': None, 'status': 'extracting'}
        job['cancel'].set()
        helper.extract_frames(job, 'https://example.test/v.mp4', None, [0], 1280, 82, 'webp')
        self.assertFalse(job_dir.exists())

        root = tempfile.mkdtemp(prefix='pagelens-media-delete-')
        (Path(root) / 'frame-00000.webp').write_bytes(tiny_webp(8, 8))
        live = {'id': 'delete-frames', 'dir': root, 'cancel': threading.Event(), 'process': None, 'status': 'ready'}
        server, thread, conn = self.http_api()
        try:
            with patch.dict(helper.JOBS, {'delete-frames': live}):
                conn.request('DELETE', '/jobs/delete-frames')
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(json.loads(response.read().decode()), {'ok': True})
            self.assertFalse(Path(root).exists())
            self.assertNotIn('delete-frames', helper.JOBS)
        finally:
            self.stop_http(server, thread, conn)
            shutil.rmtree(parent, ignore_errors=True)
            shutil.rmtree(root, ignore_errors=True)

    @needs_media_tools
    def test_real_jpeg_range_seek_writes_a_frame(self):
        with tempfile.TemporaryDirectory() as source, tempfile.TemporaryDirectory() as output:
            video = str(Path(source) / 'clip.mp4')
            subprocess.run([
                helper.executable('ffmpeg'), '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10',
                '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video,
            ], check=True)
            server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=source))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            media = f'http://127.0.0.1:{server.server_port}/clip.mp4'
            info = {
                'duration': 2,
                'formats': [{
                    'url': media,
                    'ext': 'mp4',
                    'protocol': 'http',
                    'vcodec': 'avc1',
                    'height': 180,
                    'http_headers': {'User-Agent': 'pagelens-test', 'Referer': media},
                }],
            }
            job = {'id': 'real-frame', 'purpose': 'frames', 'status': 'extracting', 'dir': output, 'cancel': threading.Event(), 'process': None}
            try:
                with patch.object(helper, 'probe_media', return_value=info):
                    helper.extract_frames(job, media, None, [0.4], 640, 82, 'jpeg')
                self.assertEqual(job['status'], 'ready', job.get('error'))
                frame = job['frames'][0]
                self.assertTrue(frame['ok'])
                self.assertEqual(frame['mime'], 'image/jpeg')
                self.assertEqual(frame['requestedSec'], 0.4)
                self.assertEqual(frame['actualSec'], 0.4)
                self.assertEqual(frame['width'], 320)
                self.assertEqual(frame['height'], 180)
                self.assertTrue((Path(output) / 'frame-00000.jpg').is_file())
                self.assertEqual(helper.parse_image_size((Path(output) / 'frame-00000.jpg').read_bytes())[0], 320)
            finally:
                server.shutdown()
                server.server_close()

    @needs_media_tools
    def test_is_blank_image_file_rejects_black_and_keeps_visible(self):
        with tempfile.TemporaryDirectory() as root:
            black = Path(root) / 'black.jpg'
            visible = Path(root) / 'visible.jpg'
            subprocess.run([
                helper.executable('ffmpeg'), '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x36:d=0.1',
                '-frames:v', '1', str(black),
            ], check=True)
            subprocess.run([
                helper.executable('ffmpeg'), '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:duration=0.1',
                '-frames:v', '1', str(visible),
            ], check=True)
            self.assertTrue(helper.is_blank_image_file(black))
            self.assertFalse(helper.is_blank_image_file(visible))

    def test_extract_frames_falls_back_to_jpeg_when_libwebp_missing(self):
        info = {
            'duration': 10,
            'formats': [{
                'url': 'https://cdn.example/720.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 720,
            }],
        }
        seen_exts = []

        def fake_run(job, args):
            out = Path(args[-1])
            seen_exts.append(out.suffix)
            if out.suffix == '.webp':
                raise RuntimeError("Unknown encoder 'libwebp'")
            out.write_bytes(tiny_jpeg(320, 180))
            return b''

        with patch.object(helper, 'ffmpeg_has_webp_encoder', return_value=False):
            job, names = self._run_frames(info, [2.0], fake_run, fmt='webp')
        self.assertEqual(seen_exts, ['.webp', '.jpg'])
        self.assertEqual(job['status'], 'ready', job.get('error'))
        self.assertEqual(job['frameFormat'], 'jpeg')
        self.assertEqual(job['frameExt'], 'jpg')
        self.assertEqual(job['frames'][0]['mime'], 'image/jpeg')
        self.assertIn('frame-00000.jpg', names)

    def test_run_classifies_ssl_certificate_error(self):
        class FakeProc:
            returncode = 1
            pid = 12345
            def communicate(self, timeout=None):
                return (
                    b'',
                    b'yt_dlp.networking.exceptions.CertificateVerifyError: [SSL: CERTIFICATE_VERIFY_FAILED] unable to get local issuer certificate',
                )

        job = {'cancel': threading.Event(), 'process': None}
        with patch.object(helper.subprocess, 'Popen', return_value=FakeProc()):
            with self.assertRaises(RuntimeError) as ctx:
                helper.run(job, ['yt-dlp', 'https://example.com/v'])
        self.assertIn('HTTPS 证书校验失败', str(ctx.exception))

    def test_score_gray_frame_blank_blur_and_bars(self):
        white = helper.score_gray_frame(bytes([255]) * (64 * 48), 64, 48)
        self.assertTrue(white['isBlackOrBlank'])
        self.assertFalse(white['isBlurry'])
        self.assertEqual(len(white['dHash64']), 16)
        self.assertEqual(len(white['blockGrid']), 9)
        self.assertTrue(all(value == 255 or value == 240 for value in white['blockGrid']))
        gray = helper.score_gray_frame(bytes([128]) * (64 * 48), 64, 48)
        self.assertFalse(gray['isBlackOrBlank'])
        self.assertTrue(gray['isBlurry'])
        self.assertLess(gray['sharpness'], 12)
        bars = bytearray()
        for _y in range(48):
            for x in range(64):
                bars.append(20 if (x // 4) % 2 == 0 else 220)
        sharp = helper.score_gray_frame(bytes(bars), 64, 48)
        self.assertFalse(sharp['isBlackOrBlank'])
        self.assertFalse(sharp['isBlurry'], sharp['sharpness'])
        self.assertGreaterEqual(sharp['sharpness'], 12)
        self.assertGreater(sharp['sharpness'], gray['sharpness'])
        self.assertGreater(sharp['structureRatio'], gray['structureRatio'])
        self.assertGreater(sharp['edgeDensity'], 0)

    def test_settle_sample_times_and_pick_settled(self):
        times = helper.settle_sample_times(40, 38, 46, 'diagram', 120)
        self.assertLessEqual(len(times), 4)
        self.assertGreaterEqual(min(times), 40.4)
        self.assertLessEqual(max(times), 46)
        self.assertTrue(all(38 <= item <= 46 for item in times))
        face = helper.settle_sample_times(10, 8, 20, 'face', 100)
        self.assertTrue(all(10.4 <= item <= 13.001 for item in face))
        clamped = helper.settle_sample_times(9.8, 0, 30, 'slide', 10)
        self.assertTrue(all(0 <= item <= 9.9 for item in clamped))
        blank = {'timestampSec': 40.4, 'isBlackOrBlank': True, 'sharpness': 9, 'structureRatio': 0, 'blockGrid': [0] * 9}
        blur = {'timestampSec': 40.4, 'isBlackOrBlank': False, 'isBlurry': True, 'sharpness': 2, 'structureRatio': 0.01, 'blockGrid': [8] * 9}
        slide = {
            'timestampSec': 44.6,
            'isBlackOrBlank': False,
            'isBlurry': False,
            'sharpness': 40,
            'structureRatio': 0.4,
            'blockGrid': [16, 200, 16, 200, 16, 200, 16, 200, 16],
        }
        self.assertEqual(helper.pick_settled([blank, blur, slide])['timestampSec'], 44.6)
        early = {'timestampSec': 41, 'isBlackOrBlank': False, 'isBlurry': False, 'sharpness': 20, 'structureRatio': 0.2, 'blockGrid': [200] * 9}
        fade = {'timestampSec': 42, 'isBlackOrBlank': False, 'isBlurry': False, 'sharpness': 90, 'structureRatio': 0.7, 'blockGrid': [0, 255, 0, 255, 0, 255, 0, 255, 0]}
        later_a = {'timestampSec': 45, 'isBlackOrBlank': False, 'isBlurry': False, 'sharpness': 30, 'structureRatio': 0.35, 'blockGrid': [32] * 9}
        later_b = {'timestampSec': 46, 'isBlackOrBlank': False, 'isBlurry': False, 'sharpness': 30, 'structureRatio': 0.35, 'blockGrid': [32] * 9}
        winner = helper.pick_settled([early, fade, later_a, later_b])
        self.assertEqual(winner['timestampSec'], 46)

    def test_settle_sample_times_exact_keeps_target(self):
        self.assertEqual(helper.settle_sample_times(9, 0, 30, 'demo', 100, exact=True), [9.0])
        shifted = helper.settle_sample_times(9, 0, 30, 'demo', 100)
        self.assertGreaterEqual(min(shifted), 9.4)

    def test_frames_post_rejects_bad_windows_and_keeps_v1(self):
        server, thread, conn = self.http_api()
        page = 'https://example.test/watch'
        seen = {}

        def capture(job, url, media_url, timestamps, width, quality, fmt):
            seen['windows'] = job.get('frameWindows')
            seen['discover'] = job.get('frameDiscover')
            job['status'] = 'ready'

        try:
            with helper.LOCK:
                previous = dict(helper.JOBS)
                helper.JOBS.clear()
            self.assertEqual(self.post_json(conn, {
                'url': page, 'purpose': 'frames', 'timestamps': [1, 2],
                'windows': [{'windowStartSec': 0, 'windowEndSec': 3}],
            })[0], 400)
            self.assertEqual(self.post_json(conn, {
                'url': page, 'purpose': 'frames', 'timestamps': [4],
                'windows': [{'windowStartSec': 8, 'windowEndSec': 2, 'visualNeed': 'slide'}],
            })[0], 400)
            self.assertEqual(helper.JOBS, {})
            with patch.object(helper, 'extract_frames', side_effect=capture):
                status, _created = self.post_json(conn, {
                    'url': page,
                    'purpose': 'frames',
                    'timestamps': [40],
                    'windows': [{
                        'targetSec': 40,
                        'windowStartSec': 38,
                        'windowEndSec': 46,
                        'visualNeed': 'diagram',
                        'label': 'arch',
                    }],
                    'discover': {'enabled': False, 'maxPeaks': 4},
                })
                self.assertEqual(status, 202)
                deadline = time.monotonic() + 2
                while 'windows' not in seen and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(seen['windows'][0]['windowStartSec'], 38)
                self.assertEqual(seen['windows'][0]['windowEndSec'], 46)
                self.assertEqual(seen['windows'][0]['visualNeed'], 'diagram')
                self.assertEqual(seen['discover']['enabled'], False)
                self.assertNotIn('discovered', helper.JOBS[next(iter(helper.JOBS))])
        finally:
            release_jobs = []
            with helper.LOCK:
                release_jobs = list(helper.JOBS.values())
                helper.JOBS.clear()
                helper.JOBS.update(previous)
            for job in release_jobs:
                helper.cancel(job)
            self.stop_http(server, thread, conn)

    def test_frames_post_keeps_duplicate_timestamps_with_distinct_windows(self):
        server, thread, conn = self.http_api()
        page = 'https://example.test/watch'
        seen = {}
        frames = [
            {'index': 0, 'requestedSec': 10.0, 'actualSec': 10.0, 'ok': True, 'mime': 'image/webp'},
            {'index': 1, 'requestedSec': 10.0, 'actualSec': 10.0, 'ok': True, 'mime': 'image/webp'},
        ]

        def capture(job, url, media_url, timestamps, width, quality, fmt):
            seen['timestamps'] = list(timestamps)
            seen['windows'] = list(job.get('frameWindows') or [])
            job['frames'] = list(frames)
            job['framesProgress'] = {'completed': len(frames), 'total': len(timestamps)}
            job['status'] = 'ready'

        try:
            with helper.LOCK:
                previous = dict(helper.JOBS)
                helper.JOBS.clear()
            with patch.object(helper, 'extract_frames', side_effect=capture):
                status, created = self.post_json(conn, {
                    'url': page,
                    'purpose': 'frames',
                    'timestamps': [10, 10],
                    'windows': [
                        {
                            'targetSec': 10,
                            'windowStartSec': 8,
                            'windowEndSec': 14,
                            'visualNeed': 'slide',
                        },
                        {
                            'targetSec': 10,
                            'windowStartSec': 8,
                            'windowEndSec': 20,
                            'visualNeed': 'diagram',
                            'exact': True,
                        },
                    ],
                })
                self.assertEqual(status, 202, created)
                deadline = time.monotonic() + 2
                while 'timestamps' not in seen and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(len(seen['timestamps']), 2)
                self.assertEqual(len(seen['windows']), 2)
                self.assertEqual(seen['timestamps'], [10.0, 10.0])
                self.assertNotEqual(seen['windows'][0].get('windowEndSec'), seen['windows'][1].get('windowEndSec'))
                self.assertIs(seen['windows'][1].get('exact'), True)
                self.assertNotIn('exact', seen['windows'][0])
                conn.request('GET', f"/jobs/{created['id']}")
                response = conn.getresponse()
                body = json.loads(response.read().decode())
                self.assertEqual(response.status, 200)
                self.assertEqual(body.get('frames'), frames)
                self.assertEqual(len(body['frames']), 2)
                self.assertTrue(all(isinstance(frame, dict) and frame.get('ok') is True and 'index' in frame for frame in body['frames']))
        finally:
            release_jobs = []
            with helper.LOCK:
                release_jobs = list(helper.JOBS.values())
                helper.JOBS.clear()
                helper.JOBS.update(previous)
            for job in release_jobs:
                helper.cancel(job)
            self.stop_http(server, thread, conn)

    def test_extract_settled_windows_download_once_and_pick_late(self):
        info = {
            'duration': 120,
            'formats': [{
                'url': 'https://cdn.example/1080.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 1080,
                'tbr': 2500,
            }],
        }
        calls = []

        def fake_run(job, args):
            calls.append(list(args))
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'video')
                return b''
            src = args[args.index('-i') + 1]
            self.assertFalse(str(src).startswith('http'))
            self.assertTrue(str(src).endswith('frames-source.mp4'))
            ss = [args[i + 1] for i, token in enumerate(args) if token == '-ss']
            self.assertGreaterEqual(len(ss), 2)
            self.assertLess(args.index('-ss'), args.index('-i'))
            Path(args[-1]).write_bytes(tiny_webp(32, 18))
            return b''

        with tempfile.TemporaryDirectory() as root:
            job = {
                'id': 'settled',
                'purpose': 'frames',
                'status': 'extracting',
                'dir': root,
                'cancel': threading.Event(),
                'process': None,
                'frameWindows': [{
                    'targetSec': 40,
                    'windowStartSec': 38,
                    'windowEndSec': 46,
                    'visualNeed': 'diagram',
                }],
            }
            with patch.object(helper, 'probe_media', return_value=info), \
                    patch.object(helper, 'downloader_args', return_value=['yt-dlp']), \
                    patch.object(helper, 'run', side_effect=fake_run), \
                    patch.object(helper, 'score_image_file', return_value=None), \
                    patch.object(helper, 'is_blank_image_file', return_value=False):
                helper.extract_frames(job, 'https://example.test/watch', 'https://cdn.example/ignored.mp4', [40], 1280, 82, 'webp')
            names = sorted(path.name for path in Path(root).iterdir())
        downloads = [args for args in calls if helper.FRAME_DOWNLOAD_FORMAT in args]
        seeks = [args for args in calls if helper.FRAME_DOWNLOAD_FORMAT not in args]
        self.assertEqual(len(downloads), 1)
        self.assertEqual(len(seeks), 4)
        self.assertEqual(job['status'], 'ready', job.get('error'))
        frame = job['frames'][0]
        self.assertTrue(frame['ok'])
        self.assertEqual(frame['requestedSec'], 40)
        self.assertGreaterEqual(frame['actualSec'], 40.4)
        self.assertNotEqual(frame['actualSec'], 40)
        self.assertIn('frame-00000.webp', names)
        self.assertFalse(any(name.startswith('cand-') or name.startswith('frames-source') for name in names))
        self.assertNotIn('discovered', job)

    def test_discover_enabled_does_not_fail_frames_when_empty(self):
        info = {
            'duration': 30,
            'formats': [{
                'url': 'https://cdn.example/720.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 720,
            }],
        }

        def fake_run(job, args):
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'not-a-video')
                return b''
            Path(args[-1]).write_bytes(tiny_webp(16, 16))
            return b''

        with tempfile.TemporaryDirectory() as root:
            job = {
                'id': 'discover',
                'purpose': 'frames',
                'status': 'extracting',
                'dir': root,
                'cancel': threading.Event(),
                'process': None,
                'frameWindows': [{
                    'targetSec': 4,
                    'windowStartSec': 2,
                    'windowEndSec': 8,
                    'visualNeed': 'slide',
                }],
                'frameDiscover': {'enabled': True, 'maxPeaks': 4, 'durationSec': 30},
            }
            with patch.object(helper, 'probe_media', return_value=info), \
                    patch.object(helper, 'downloader_args', return_value=['yt-dlp']), \
                    patch.object(helper, 'run', side_effect=fake_run), \
                    patch.object(helper, 'score_image_file', return_value=None), \
                    patch.object(helper, 'is_blank_image_file', return_value=False), \
                    patch.object(helper, 'discover_visual_peaks', return_value=[]):
                helper.extract_frames(job, 'https://example.test/watch', None, [4], 1280, 82, 'webp')
        self.assertEqual(job['status'], 'ready', job.get('error'))
        self.assertEqual(job['discovered'], [])
        self.assertTrue(job['frames'][0]['ok'])

    def test_v2_same_timestamp_windows_preserve_1_to_1_identity_and_exact_flag(self):
        self.assertEqual(
            len(helper.dedupe_aligned_frame_slots(
                [10.0, 10.0],
                [
                    {'targetSec': 10.0, 'windowStartSec': 8.0, 'windowEndSec': 14.0, 'visualNeed': 'slide'},
                    {'targetSec': 10.0, 'windowStartSec': 8.0, 'windowEndSec': 14.0, 'visualNeed': 'slide', 'exact': True},
                ],
            )[0]),
            2,
        )
        info = {
            'duration': 60,
            'formats': [{
                'url': 'https://cdn.example/720.mp4',
                'ext': 'mp4',
                'protocol': 'https',
                'vcodec': 'avc1',
                'height': 720,
            }],
        }
        seek_calls = []

        def fake_run(job, args):
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'video')
                return b''
            seek_calls.append(list(args))
            Path(args[-1]).write_bytes(tiny_webp(24, 16))
            return b''

        with tempfile.TemporaryDirectory() as root:
            job = {
                'id': 'aba',
                'purpose': 'frames',
                'status': 'extracting',
                'dir': root,
                'cancel': threading.Event(),
                'process': None,
                'frameWindows': [
                    {'targetSec': 10, 'windowStartSec': 8, 'windowEndSec': 14, 'visualNeed': 'slide'},
                    {'targetSec': 10, 'windowStartSec': 8, 'windowEndSec': 14, 'visualNeed': 'slide', 'exact': True},
                    {'targetSec': 10, 'windowStartSec': 8, 'windowEndSec': 14, 'visualNeed': 'slide'},
                ],
            }
            with patch.object(helper, 'probe_media', return_value=info), \
                    patch.object(helper, 'downloader_args', return_value=['yt-dlp']), \
                    patch.object(helper, 'run', side_effect=fake_run), \
                    patch.object(helper, 'score_image_file', return_value=None), \
                    patch.object(helper, 'is_blank_image_file', return_value=False):
                helper.extract_frames(job, 'https://example.test/watch', None, [10, 10, 10], 1280, 82, 'webp')
            self.assertEqual(job['status'], 'ready', job.get('error'))
            self.assertEqual([f['index'] for f in job['frames']], [0, 1, 2])
            self.assertGreaterEqual(job['frames'][0]['actualSec'], 10.4)
            self.assertEqual(job['frames'][1]['actualSec'], 10.0)
            self.assertEqual(job['frames'][2]['actualSec'], job['frames'][0]['actualSec'])
            self.assertTrue((Path(root) / 'frame-00000.webp').is_file())
            self.assertTrue((Path(root) / 'frame-00001.webp').is_file())
            self.assertTrue((Path(root) / 'frame-00002.webp').is_file())
            # Slot 0 (<=4 seeks) + Slot 1 (exact=1 seek); Slot 2 memoized from Slot 0 (0 extra seeks).
            self.assertEqual(len(seek_calls), 5)

        # Distinct window targetSec overrides with identical outer timestamps must not collide in slot_cache.
        override_seeks = []

        def fake_override_run(job, args):
            if helper.FRAME_DOWNLOAD_FORMAT in args:
                Path(job['dir'], 'frames-source.mp4').write_bytes(b'video')
                return b''
            override_seeks.append(list(args))
            Path(args[-1]).write_bytes(tiny_webp(24, 16))
            return b''

        with tempfile.TemporaryDirectory() as root:
            job2 = {
                'id': 'override',
                'purpose': 'frames',
                'status': 'extracting',
                'dir': root,
                'cancel': threading.Event(),
                'process': None,
                'frameWindows': [
                    {'targetSec': 10, 'windowStartSec': 8, 'windowEndSec': 16, 'visualNeed': 'slide', 'exact': True},
                    {'targetSec': 12, 'windowStartSec': 8, 'windowEndSec': 16, 'visualNeed': 'slide', 'exact': True},
                    {'targetSec': 10, 'windowStartSec': 8, 'windowEndSec': 16, 'visualNeed': 'slide', 'exact': True},
                ],
            }
            with patch.object(helper, 'probe_media', return_value=info), \
                    patch.object(helper, 'downloader_args', return_value=['yt-dlp']), \
                    patch.object(helper, 'run', side_effect=fake_override_run), \
                    patch.object(helper, 'score_image_file', return_value=None), \
                    patch.object(helper, 'is_blank_image_file', return_value=False):
                helper.extract_frames(job2, 'https://example.test/watch', None, [10, 10, 10], 1280, 82, 'webp')
            self.assertEqual([f['actualSec'] for f in job2['frames']], [10.0, 12.0, 10.0])
            self.assertEqual(len(override_seeks), 2)


class CpuCapTest(unittest.TestCase):
    def setUp(self):
        lookup = patch.object(helper, 'find_executable', return_value=None)
        lookup.start()
        self.addCleanup(lookup.stop)

    def _analyze_job_subprocess_call(self, parent_env):
        with (
            tempfile.TemporaryDirectory() as root,
            patch.dict(os.environ, parent_env, clear=True),
            patch.object(helper.subprocess, 'Popen') as popen,
        ):
            output = Path(root) / 'analysis.json'
            job = {'id': 'job-cap', 'cancel': threading.Event(), 'dir': root, 'analysisStatus': 'running'}
            proc = popen.return_value
            proc.returncode = 0

            def communicate(timeout=None):
                output.write_text('{"spans":[]}', encoding='utf-8')
                return (b'', b'')

            proc.communicate.side_effect = communicate
            helper.analyze_job(job)
            self.assertEqual(job['analysisStatus'], 'ready', job.get('analysisError'))
            popen.assert_called_once()
            self.assertIsNot(popen.call_args.kwargs['env'], os.environ)
            self.assertEqual(os.environ.copy(), parent_env)
            return popen.call_args

    def test_analyze_job_passes_thread_cap_env(self):
        call = self._analyze_job_subprocess_call({
            'PAGELENS_ANALYSIS_THREADS': '2',
            'MKL_NUM_THREADS': '7',
        })
        env = call.kwargs['env']
        argv = call.args[0]
        self.assertEqual(env['OMP_NUM_THREADS'], '2')
        self.assertEqual(env['OPENBLAS_NUM_THREADS'], '2')
        self.assertEqual(env['NUMEXPR_NUM_THREADS'], '2')
        self.assertEqual(env['VECLIB_MAXIMUM_THREADS'], '2')
        self.assertEqual(env['MKL_NUM_THREADS'], '7')
        self.assertTrue(str(argv[1]).endswith('audio_analysis.py'))

    def test_analyze_job_passes_resource_env_defaults(self):
        env = self._analyze_job_subprocess_call({}).kwargs['env']
        self.assertEqual(env['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.35')
        self.assertEqual(env['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.2')
        self.assertEqual(env['PAGELENS_ANALYSIS_NICE'], '10')
        self.assertEqual(env['PAGELENS_GPU_YIELD_MS'], '25')

    def test_analyze_job_applies_resource_env_overrides(self):
        cases = (
            ('0.60', '0.30', '0.6', '0.3'),
            ('0.45', '0.80', '0.45', '0.45'),
            ('invalid', '0.12', '0.35', '0.12'),
            ('0.55', 'nan', '0.55', '0.2'),
            ('-0.1', '1.5', '0.35', '0.2'),
            ('0.0', '0.2', '0.0', '0.2'),
        )
        for high, low, expected_high, expected_low in cases:
            with self.subTest(high=high, low=low):
                call = self._analyze_job_subprocess_call({
                    'PAGELENS_MPS_HIGH_WATERMARK_RATIO': high,
                    'PAGELENS_MPS_LOW_WATERMARK_RATIO': low,
                    'PAGELENS_ANALYSIS_NICE': '6',
                    'PAGELENS_GPU_YIELD_MS': '40',
                })
                env = call.kwargs['env']
                self.assertEqual(env['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], expected_high)
                self.assertEqual(env['PYTORCH_MPS_LOW_WATERMARK_RATIO'], expected_low)
                self.assertEqual(env['PAGELENS_ANALYSIS_NICE'], '6')
                self.assertEqual(env['PAGELENS_GPU_YIELD_MS'], '40')

                # Standalone worker normalization must match launcher normalization identically.
                with patch.dict(os.environ, {
                    'PAGELENS_MPS_HIGH_WATERMARK_RATIO': high,
                    'PAGELENS_MPS_LOW_WATERMARK_RATIO': low,
                }, clear=True):
                    audio_analysis._cap_mps_watermarks()
                    self.assertEqual(os.environ['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], expected_high)
                    self.assertEqual(os.environ['PYTORCH_MPS_LOW_WATERMARK_RATIO'], expected_low)

    def test_analyze_job_respects_external_pytorch_mps_high_watermark(self):
        call = self._analyze_job_subprocess_call({
            'PYTORCH_MPS_HIGH_WATERMARK_RATIO': '0.750',
            'PAGELENS_MPS_HIGH_WATERMARK_RATIO': '0.5',
            'PAGELENS_MPS_LOW_WATERMARK_RATIO': '0.3',
        })
        env = call.kwargs['env']
        self.assertEqual(env['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.750')
        self.assertNotIn('PYTORCH_MPS_LOW_WATERMARK_RATIO', env)

    def test_analyze_job_skips_mps_high_when_external_low_exceeds_default_high(self):
        def check_effective_env(overrides):
            launched_env = self._analyze_job_subprocess_call(overrides).kwargs['env']
            with patch.dict(os.environ, launched_env, clear=True):
                audio_analysis._cap_mps_watermarks()
                worker_env = dict(os.environ)
            return launched_env, worker_env

        for external_low, configured_high in (
            ('0.6', None),
            ('0x1p-1', None),
            ('0.5trailing', None),
            ('0.3499999', '0.3499996'),
        ):
            with self.subTest(external_low=external_low, configured_high=configured_high):
                overrides = {'PYTORCH_MPS_LOW_WATERMARK_RATIO': external_low}
                if configured_high is not None:
                    overrides['PAGELENS_MPS_HIGH_WATERMARK_RATIO'] = configured_high
                for step, env in zip(('launcher', 'worker'), check_effective_env(overrides)):
                    with self.subTest(step=step):
                        self.assertEqual(env['PYTORCH_MPS_LOW_WATERMARK_RATIO'], external_low)
                        self.assertNotIn('PYTORCH_MPS_HIGH_WATERMARK_RATIO', env)

        # Full-precision valid pair (low <= high) preserves full precision across both launcher and worker.
        for step, env in zip(('launcher', 'worker'), check_effective_env({
            'PYTORCH_MPS_LOW_WATERMARK_RATIO': '0.3500003',
            'PAGELENS_MPS_HIGH_WATERMARK_RATIO': '0.3500004',
        })):
            with self.subTest(step=step, case='full_precision_valid'):
                self.assertEqual(env['PYTORCH_MPS_LOW_WATERMARK_RATIO'], '0.3500003')
                self.assertEqual(env['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.3500004')

        # Values at or below the default high (including '0_5' -> 0.0 under C strtod() and hex '0x1p-3' -> 0.125)
        # remain respected while emitting the default high watermark across both launcher and worker startup.
        for external_low in ('0.15', '0_5', '0x1p-3'):
            with self.subTest(external_low=external_low):
                overrides = {'PYTORCH_MPS_LOW_WATERMARK_RATIO': external_low}
                for step, env in zip(('launcher', 'worker'), check_effective_env(overrides)):
                    with self.subTest(step=step):
                        self.assertEqual(env['PYTORCH_MPS_LOW_WATERMARK_RATIO'], external_low)
                        self.assertEqual(env['PYTORCH_MPS_HIGH_WATERMARK_RATIO'], '0.35')

    def test_get_background_returns_404_when_analysis_reports_no_background(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / 'background-00000.wav').write_bytes(b'RIFFstale')
            job_id = 'bg404test'
            job = {
                'id': job_id,
                'status': 'ready',
                'dir': root,
                'created': time.time(),
                'parts': [{'index': 0, 'start': 0, 'duration': 5}],
                'analysis': {'background': False, 'spans': []},
            }
            server = helper.ThreadingHTTPServer(('127.0.0.1', 0), helper.Handler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            with helper.LOCK:
                helper.JOBS[job_id] = job
            try:
                conn = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
                try:
                    conn.request('GET', f'/jobs/{job_id}/background/0')
                    response = conn.getresponse()
                    response.read()
                    self.assertEqual(response.status, 404)
                finally:
                    conn.close()
            finally:
                with helper.LOCK:
                    helper.JOBS.pop(job_id, None)
                server.shutdown()
                server.server_close()

    def test_extract_ffmpeg_is_single_threaded_and_maps_first_audio(self):
        calls = []

        def fake_download(job, target, root):
            source = Path(root) / 'source.wav'
            source.write_bytes(b'wav')
            return source

        def fake_run(job, args, env=None):
            recorded = list(args)
            calls.append(recorded)
            tool = Path(recorded[0]).name
            if tool == 'ffprobe':
                return json.dumps({'format': {'duration': '1.0'}}).encode()
            if tool == 'ffmpeg':
                (Path(job['dir']) / 'part-00000.wav').write_bytes(b'RIFF')
                return b''
            raise AssertionError(recorded)

        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as cache:
            job = {'dir': root, 'cancel': threading.Event(), 'process': None, 'purpose': 'audio'}
            with patch.object(helper, 'CACHE_DIR', Path(cache)), \
                    patch.object(helper, 'probe_media', return_value={'duration': 1}), \
                    patch.object(helper, 'fetch_subtitles', return_value=None), \
                    patch.object(helper, 'download_source_file', side_effect=fake_download), \
                    patch.object(helper, 'has_audio_stream', return_value=True), \
                    patch.object(helper, 'executable', side_effect=lambda name: name), \
                    patch.object(helper, 'run', side_effect=fake_run):
                helper.extract(job, 'https://fixture.test/cpu-cap', None)
            self.assertEqual(job['status'], 'ready', job.get('error'))
            ffmpeg = [args for args in calls if Path(args[0]).name == 'ffmpeg']
            self.assertEqual(len(ffmpeg), 1)
            args = ffmpeg[0]
            self.assertLess(args.index('-threads'), args.index('-i'))
            self.assertEqual(args[args.index('-threads') + 1], '1')
            self.assertGreater(args.index('-map'), args.index('-i'))
            self.assertEqual(args[args.index('-map') + 1], '0:a:0')
            self.assertIn('pcm_s16le', args)
            self.assertNotIn('-ss', args)
            meta_files = list(Path(cache).glob('*/meta.json'))
            self.assertEqual(len(meta_files), 1)
            meta = json.loads(meta_files[0].read_text(encoding='utf-8'))
            self.assertEqual(meta['subtitles_checked_version'], helper.SUBTITLE_VERSION)

    def test_cache_hit_skips_subtitle_probe_after_negative_check(self):
        with tempfile.TemporaryDirectory() as cache, tempfile.TemporaryDirectory() as root, \
                tempfile.TemporaryDirectory() as root2, tempfile.TemporaryDirectory() as root3:
            with patch.object(helper, 'CACHE_DIR', Path(cache)), \
                    patch.object(helper, 'downloader_args', return_value=['yt-dlp']) as downloader_args:
                target = 'https://fixture.test/no-subs'
                entry = helper.cache_entry_dir(target)
                entry.mkdir(parents=True)
                (entry / 'part-00000.wav').write_bytes(b'RIFF')
                meta = {
                    'duration': 1.5,
                    'parts': [{'index': 0, 'start': 0, 'duration': 1.5}],
                    'part_seconds': helper.PART_SECONDS,
                    'subtitles_checked_version': helper.SUBTITLE_VERSION,
                }
                meta_file = entry / 'meta.json'
                meta_file.write_text(json.dumps(meta), encoding='utf-8')
                job = {'dir': root, 'cancel': threading.Event(), 'purpose': 'audio'}
                with patch.object(helper, 'run', side_effect=AssertionError('yt-dlp')), \
                        patch.object(helper, 'fetch_subtitles', side_effect=AssertionError('fetch')):
                    self.assertTrue(helper.apply_extract_cache(job, target, Path(root)))
                downloader_args.assert_not_called()
                self.assertEqual(job['status'], 'ready')
                self.assertFalse(job.get('subtitles'))

                meta.pop('subtitles_checked_version')
                meta_file.write_text(json.dumps(meta), encoding='utf-8')
                probed = {'calls': 0}

                def fake_run(job, args, env=None):
                    probed['calls'] += 1
                    self.assertIn('--dump-single-json', args)
                    return json.dumps({'id': 'none'}).encode()

                job2 = {'dir': root2, 'cancel': threading.Event(), 'purpose': 'audio'}
                with patch.object(helper, 'run', side_effect=fake_run), \
                        patch.object(helper, 'fetch_subtitles', return_value=[]):
                    self.assertTrue(helper.apply_extract_cache(job2, target, Path(root2)))
                self.assertEqual(probed['calls'], 1)
                saved = json.loads(meta_file.read_text(encoding='utf-8'))
                self.assertEqual(saved['subtitles_checked_version'], helper.SUBTITLE_VERSION)
                self.assertNotIn('subtitles', saved)

                job3 = {'dir': root3, 'cancel': threading.Event(), 'purpose': 'audio'}
                with patch.object(helper, 'run', side_effect=AssertionError('yt-dlp')), \
                        patch.object(helper, 'fetch_subtitles', side_effect=AssertionError('fetch')):
                    self.assertTrue(helper.apply_extract_cache(job3, target, Path(root3)))
                downloader_args.assert_called_once_with()

    def test_image_preview_ffmpeg_is_one_thread_and_one_frame(self):
        with tempfile.TemporaryDirectory() as root:
            image = Path(root) / 'frame.jpg'
            image.write_bytes(b'\xff\xd8')
            with patch.object(helper, 'find_executable', return_value='ffmpeg'), \
                    patch.object(helper.subprocess, 'run') as run:
                run.return_value.returncode = 1
                run.return_value.stdout = b''
                self.assertIsNone(helper.score_image_file(image))
                self.assertFalse(helper.is_blank_image_file(image))
            self.assertEqual(run.call_count, 2)
            for call in run.call_args_list:
                args = call.args[0]
                self.assertLess(args.index('-threads'), args.index('-i'))
                self.assertEqual(args[args.index('-threads') + 1], '1')
                self.assertIn('-frames:v', args)
                self.assertEqual(args[args.index('-frames:v') + 1], '1')


if __name__ == '__main__':
    unittest.main()
