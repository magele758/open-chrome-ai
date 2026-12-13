#!/usr/bin/env python3
"""Bare-Ubuntu CI parity for tools/test_*.py, then the full local suite.

Stage 1 matches `.github/workflows/test.yml` (`python -m unittest discover -s tools -p 'test_*.py' -v`)
on a clean host that does not have ffmpeg, ffprobe, yt-dlp, deno, or node.
`@unittest.skipUnless(shutil.which(...))` runs at import time, so the lookup
patches are installed inside a fresh interpreter before discovery.

Stage 2 repeats discovery with this machine's real PATH so optional binaries
and numpy/torch integration tests still run.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import argparse
import errno
import os
import shlex
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
_BARE_FLAG = 'PAGELENS_PYTHON_CI_BARE'
# python and python3 stay resolvable; the CI image still has an interpreter.
_BARE_ABSENT = frozenset({'ffmpeg', 'ffprobe', 'yt-dlp', 'deno', 'node'})
_REAL_WHICH = shutil.which
_REAL_POPEN = subprocess.Popen


def _command_name(cmd) -> str:
    if isinstance(cmd, bytes):
        text = os.fsdecode(cmd)
    else:
        text = str(cmd)
    return os.path.basename(text)


def _popen_command_name(args, shell: bool) -> str | None:
    if isinstance(args, (str, bytes, os.PathLike)):
        text = os.fsdecode(args)
        if shell:
            try:
                tokens = shlex.split(text)
            except ValueError:
                tokens = text.split()
            return _command_name(tokens[0]) if tokens else None
        return _command_name(text)
    try:
        items = list(args)
    except TypeError:
        return None
    if not items:
        return None
    return _command_name(items[0])


class _BarePopen(_REAL_POPEN):
    def __init__(self, args, *pargs, **kwargs):
        executable = kwargs.get('executable')
        name = _command_name(executable) if executable is not None else _popen_command_name(args, bool(kwargs.get('shell')))
        if name in _BARE_ABSENT:
            raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), name)
        super().__init__(args, *pargs, **kwargs)


def _bare_which(cmd, mode=os.F_OK | os.X_OK, path=None):
    if _command_name(cmd) in _BARE_ABSENT:
        return None
    return _REAL_WHICH(cmd, mode=mode, path=path)


def _missing_executable(_name: str):
    return None


def _install_bare_lookups() -> None:
    """Hide media binaries the way a fresh ubuntu-latest runner does.

    `media_helper.find_executable` also searches Homebrew, /usr/local, and
    conda prefixes, and several helpers fall back to invoking bare binary names
    via `subprocess.run`/`Popen`, so guard all three layers.
    """
    shutil.which = _bare_which
    subprocess.Popen = _BarePopen
    sys.path.insert(0, str(_REPO / 'tools'))
    import media_helper
    media_helper.find_executable = _missing_executable


def _bare_lookups_hold() -> str | None:
    for kept in ('python', 'python3'):
        if shutil.which(kept) != _REAL_WHICH(kept):
            return f'bare harness hid {kept}'
    for name in sorted(_BARE_ABSENT):
        if shutil.which(name) is not None:
            return f'bare harness still resolved {name}'
    import media_helper
    if any(media_helper.find_executable(name) is not None for name in (*_BARE_ABSENT, 'python3')):
        return 'media_helper.find_executable still resolved a command'
    try:
        subprocess.run(['ffmpeg', '-version'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except FileNotFoundError:
        pass
    else:
        return 'bare harness still executed ffmpeg via subprocess'
    return None


def _run_bare_suite() -> int:
    os.chdir(_REPO)
    _install_bare_lookups()
    problem = _bare_lookups_hold()
    if problem:
        print(problem, file=sys.stderr)
        return 1
    suite = unittest.defaultTestLoader.discover('tools', pattern='test_*.py')
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if result.testsRun == 0 or not result.wasSuccessful():
        return 1
    return 0


def _spawn(cmd: list[str], env: dict[str, str] | None = None) -> int:
    completed = subprocess.run(cmd, cwd=_REPO, env=env)
    if completed.returncode is None:
        return 1
    return completed.returncode


def main(argv: list[str] | None = None) -> int:
    if os.environ.get(_BARE_FLAG) == '1':
        # Drop the flag before imports so collected tests see a normal environment.
        os.environ.pop(_BARE_FLAG, None)
        return _run_bare_suite()

    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--bare-only', action='store_true', help='run only the bare Ubuntu CI parity stage')
    group.add_argument('--full-only', action='store_true', help='run only the full local unittest discovery')
    args = parser.parse_args(argv)

    if not args.full_only:
        print('==> Stage 1: bare Ubuntu CI parity', file=sys.stderr)
        env = os.environ.copy()
        env[_BARE_FLAG] = '1'
        env['PYTHONUNBUFFERED'] = '1'
        code = _spawn([sys.executable, str(Path(__file__).resolve())], env)
        if code != 0:
            print('bare CI parity failed; full suite was not started', file=sys.stderr)
            return code

    if not args.bare_only:
        print('==> Stage 2: full local suite', file=sys.stderr)
        code = _spawn([sys.executable, '-m', 'unittest', 'discover', '-s', 'tools', '-p', 'test_*.py', '-v'])
        if code != 0:
            return code
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
