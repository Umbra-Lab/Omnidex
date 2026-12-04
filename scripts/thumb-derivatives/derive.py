#!/usr/bin/env python
"""Bounded-size copies of pack thumbnails, ready to feed an image embedding model.

Reads the library database read-only and writes, beside it by default:

    derivatives/thumbs-512/<key>.jpg    RGB, longest side at most 512 px, never upscaled
    derivatives/thumbs-512/manifest.jsonl   one line per asset: id, file, source, sizes

Only local thumbnail files are used; nothing is downloaded. Re-running makes the missing
copies, replaces those whose source changed and deletes copies no asset uses any more.
Courses are left out, as are assets matching --exclude (the same rule as the Oracle's
ORACLE_EXCLUDE).

The run starts a second process that ends it if its memory passes --limit-mb, so one
oversized image cannot take the machine down.

Usage:
  python derive.py [--db PATH] [--out DIR] [--size 512] [--limit N] [--limit-mb 3072]

Needs Pillow (pip install pillow).
"""

import argparse
import ctypes
import hashlib
import json
import os
import pathlib
import re
import signal
import sqlite3
import subprocess
import sys
import time
import warnings

from PIL import Image

MAX_PIXELS = 100_000_000
BACKGROUND = (128, 128, 128)
DERIVATIVE_NAME = re.compile(r'^[0-9a-f]{20}\.jpg$')


def memory_bytes(pid):
    """Private memory of a running process, or None once it has gone."""
    if os.name == 'nt':
        return _windows_memory(pid)
    try:
        with open(f'/proc/{pid}/status', encoding='ascii') as status:
            fields = dict(line.split(':', 1) for line in status)
        if fields['State'].strip().startswith('Z'):
            return None
        return sum(int(fields.get(k, '0 kB').split()[0]) for k in ('VmRSS', 'VmSwap')) * 1024
    except (OSError, KeyError):
        pass
    found = subprocess.run(['ps', '-o', 'rss=', '-p', str(pid)], capture_output=True, text=True)
    return int(found.stdout) * 1024 if found.stdout.strip() else None


def _windows_memory(pid):
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [('cb', wintypes.DWORD), ('faults', wintypes.DWORD)] + [
            (name, ctypes.c_size_t)
            for name in (
                'peak_set',
                'set',
                'peak_paged',
                'paged',
                'peak_nonpaged',
                'nonpaged',
                'pagefile',
                'peak_pagefile',
                'private',
            )
        ]

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
    kernel.K32GetProcessMemoryInfo.argtypes = (
        wintypes.HANDLE,
        ctypes.POINTER(Counters),
        wintypes.DWORD,
    )
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.OpenProcess(0x1000 | 0x0010, False, pid)  # query limited, VM read
    if not handle:
        return None
    try:
        code = wintypes.DWORD()
        if not kernel.GetExitCodeProcess(handle, ctypes.byref(code)) or code.value != 259:
            return None  # 259 is STILL_ACTIVE
        counters = Counters(cb=ctypes.sizeof(Counters))
        if not kernel.K32GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
            return None
        return counters.private
    finally:
        kernel.CloseHandle(handle)


def watch(pid, limit_mb, log_path, interval=0.5):
    """Kill `pid` if it grows past the ceiling. Returns when the process has gone."""
    while True:
        used = memory_bytes(pid)
        if used is None:
            return False
        if used > limit_mb * 1024 * 1024:
            os.kill(pid, signal.SIGTERM)
            with open(log_path, 'a', encoding='utf-8') as log:
                log.write(
                    f'{time.strftime("%Y-%m-%d %H:%M:%S")} killed {pid} at '
                    f'{used // 2**20} MB (limit {limit_mb} MB)\n'
                )
            return True
        time.sleep(interval)


def arm_watchdog(limit_mb, log_path):
    """Start the watching process and wait until it says it is watching."""
    child = subprocess.Popen(
        [sys.executable, os.path.abspath(__file__), '--watch', str(os.getpid()), str(limit_mb), str(log_path)],
        stdout=subprocess.PIPE,
        text=True,
    )
    if child.stdout.readline().strip() != 'armed':
        child.kill()
        raise SystemExit('The memory watchdog did not start; refusing to run without it.')
    return child


def eligible_assets(db_path, exclude):
    """(id, thumbnail path or '') for every present pack that is not excluded."""
    db = sqlite3.connect(f'{pathlib.Path(db_path).resolve().as_uri()}?mode=ro', uri=True)
    try:
        rows = db.execute(
            'SELECT a.id, a.file_path, a.thumbnail_path, l.name, l.path FROM assets a '
            'LEFT JOIN scan_locations l ON l.id = a.scan_location_id '
            'WHERE a.content_format IS NULL AND a.missing_since IS NULL ORDER BY a.id'
        ).fetchall()
    finally:
        db.close()
    for asset_id, path, thumbnail, location_name, location_path in rows:
        haystack = f'{path}\n{location_name or ""}\n{location_path or ""}'.lower()
        if not any(pattern in haystack for pattern in exclude):
            yield asset_id, thumbnail or ''


def derivative_key(source, stat, size):
    seed = f'{os.path.normcase(source)}\0{stat.st_size}\0{stat.st_mtime_ns}\0{size}'
    return hashlib.sha256(seed.encode('utf-8', 'surrogatepass')).hexdigest()[:20]


def make_derivative(source, target, size):
    """Write the bounded RGB copy. Returns (source size, derivative size)."""
    with warnings.catch_warnings():
        # Pillow warns below the ceiling enforced here.
        warnings.simplefilter('ignore', Image.DecompressionBombWarning)
        image = Image.open(source)
    with image:
        original = image.size
        if original[0] * original[1] > MAX_PIXELS:
            raise ValueError(f'{original[0]}x{original[1]} is over {MAX_PIXELS} pixels')
        image.draft('RGB', (size, size))
        image.thumbnail((size, size), Image.Resampling.LANCZOS)
        if image.mode in ('RGBA', 'LA') or 'transparency' in image.info:
            rgba = image.convert('RGBA')
            flat = Image.new('RGB', rgba.size, BACKGROUND)
            flat.paste(rgba, mask=rgba.getchannel('A'))
        else:
            flat = image.convert('RGB')
    partial = target.with_suffix('.part')
    flat.save(partial, 'JPEG', quality=90)
    os.replace(partial, target)
    return original, flat.size


def read_manifest(path):
    try:
        with open(path, encoding='utf-8') as manifest:
            return {entry['file']: entry for entry in map(json.loads, manifest)}
    except (OSError, ValueError, KeyError):
        return {}


def derive(db_path, out, size, exclude, limit=0, log=print):
    out.mkdir(parents=True, exist_ok=True)
    for leftover in out.glob('*.part'):  # a run that was killed mid-write
        leftover.unlink()
    manifest_path = out / 'manifest.jsonl'
    known = read_manifest(manifest_path)
    entries, counts = [], dict.fromkeys(('made', 'kept', 'no_thumbnail', 'failed', 'removed'), 0)
    for asset_id, source in eligible_assets(db_path, exclude):
        try:
            stat = os.stat(source) if source else None
        except OSError:
            stat = None
        if stat is None:
            counts['no_thumbnail'] += 1
            continue
        if limit and len(entries) >= limit:
            break
        name = f'{derivative_key(source, stat, size)}.jpg'
        target = out / name
        previous = known.get(name)
        if previous and target.is_file():
            counts['kept'] += 1
            sizes = previous['source_size'], previous['size']
        else:
            try:
                sizes = make_derivative(source, target, size)
            except Exception as error:  # one bad image must not end the run
                log(f'asset {asset_id}: {source}: {error}')
                counts['failed'] += 1
                continue
            counts['made'] += 1
        entry = {
            'asset_id': asset_id,
            'file': name,
            'source': source,
            'source_size': list(sizes[0]),
            'size': list(sizes[1]),
        }
        entries.append(entry)
        known[name] = entry

    partial = manifest_path.with_suffix('.part')
    with open(partial, 'w', encoding='utf-8') as manifest:
        manifest.writelines(f'{json.dumps(e, ensure_ascii=False)}\n' for e in entries)
    os.replace(partial, manifest_path)
    # A partial run does not know which of the other copies are still wanted.
    if not limit:
        wanted = {e['file'] for e in entries}
        for path in out.iterdir():
            if DERIVATIVE_NAME.match(path.name) and path.name not in wanted:
                path.unlink()
                counts['removed'] += 1
    return counts


def default_db():
    return os.path.join(os.environ.get('APPDATA', '.'), 'omnidex', 'omnidex.db')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--db', default=os.environ.get('ORACLE_DB') or default_db())
    parser.add_argument('--out', help='default: derivatives/thumbs-SIZE beside the database')
    parser.add_argument('--size', type=int, default=512)
    parser.add_argument('--limit', type=int, default=0, help='stop after this many assets')
    parser.add_argument('--limit-mb', type=int, default=3072, help='memory ceiling')
    parser.add_argument('--exclude', default=os.environ.get('ORACLE_EXCLUDE', 'telegram'))
    args = parser.parse_args(argv)
    if not os.path.isfile(args.db):
        raise SystemExit(f'No database at {args.db}')
    out = pathlib.Path(args.out or pathlib.Path(args.db).parent / 'derivatives' / f'thumbs-{args.size}')
    out.mkdir(parents=True, exist_ok=True)
    exclude = [p.strip().lower() for p in args.exclude.split(';') if p.strip()]
    watchdog = arm_watchdog(args.limit_mb, out / 'watchdog.log')
    try:
        counts = derive(args.db, out, args.size, exclude, args.limit)
    finally:
        watchdog.kill()
        watchdog.wait()
    print(f'{out}: ' + ', '.join(f'{k.replace("_", " ")} {v}' for k, v in counts.items()))


if __name__ == '__main__':
    if len(sys.argv) == 5 and sys.argv[1] == '--watch':
        print('armed', flush=True)
        sys.stdout.close()
        watch(int(sys.argv[2]), int(sys.argv[3]), sys.argv[4])
    else:
        main()
