"""Tests for the gzip-at-rest sync helpers.  Run: python3 -m pytest .github/gha_scripts/tests"""
import gzip
import json
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SCRIPTS))
import gz_store  # noqa: E402


def listing(*entries):
    return [{'Path': p, 'Name': Path(p).name, 'Size': size, 'ModTime': mod, 'IsDir': False}
            for p, size, mod in entries]


def write_manifest(root, prefix, entries):
    (root / '.sync-manifest.json').write_text(json.dumps(
        {'sources': [{'remote': 'r:', 'prefix': prefix, 'files': entries}]}))


# --- plan: which Drive files must be downloaded ------------------------------

def test_plan_downloads_only_files_not_stored_yet(tmp_path):
    root, prefix = tmp_path / 'replays', 'drive'
    target = root / prefix
    target.mkdir(parents=True)
    (target / 'old.json.gz').write_bytes(gzip.compress(b'{}', mtime=0))
    lst = listing(('old.json', 2, 't1'), ('new.json', 2, 't1'), ('sub/deep.json', 2, 't1'))
    write_manifest(root, prefix, lst[:1])

    assert gz_store.plan(root, prefix, lst) == ['new.json', 'sub/deep.json']


def test_plan_redownloads_a_file_changed_on_drive(tmp_path):
    root, prefix = tmp_path / 'replays', 'drive'
    (root / prefix).mkdir(parents=True)
    (root / prefix / 'g.json.gz').write_bytes(gzip.compress(b'{}', mtime=0))
    write_manifest(root, prefix, listing(('g.json', 2, 'old-time')))

    assert gz_store.plan(root, prefix, listing(('g.json', 2, 'new-time'))) == ['g.json']
    assert gz_store.plan(root, prefix, listing(('g.json', 3, 'old-time'))) == ['g.json']
    assert gz_store.plan(root, prefix, listing(('g.json', 2, 'old-time'))) == []


def test_plan_keeps_non_json_files_as_they_are(tmp_path):
    root, prefix = tmp_path / 'replays', 'drive'
    (root / prefix).mkdir(parents=True)
    (root / prefix / 'notes.txt').write_text('x')
    write_manifest(root, prefix, listing(('notes.txt', 1, 't')))

    assert gz_store.plan(root, prefix, listing(('notes.txt', 1, 't'))) == []


# --- store: gzip downloads into the collection -------------------------------

def test_store_gzips_json_deterministically_and_removes_plain_copy(tmp_path):
    staging, target = tmp_path / 'staging', tmp_path / 'target'
    (staging / 'sub').mkdir(parents=True)
    (staging / 'sub' / 'a b (2).json').write_bytes(b'{"map": "M"}')
    (staging / 'readme.txt').write_bytes(b'hi')
    (target / 'sub').mkdir(parents=True)
    (target / 'sub' / 'a b (2).json').write_bytes(b'{"stale": 1}')

    stored = gz_store.store(staging, target)

    gz = target / 'sub' / 'a b (2).json.gz'
    assert gzip.decompress(gz.read_bytes()) == b'{"map": "M"}'
    assert gz.read_bytes() == gzip.compress(b'{"map": "M"}', 9, mtime=0)   # byte-stable
    assert not (target / 'sub' / 'a b (2).json').exists()
    assert (target / 'readme.txt').read_bytes() == b'hi'
    assert sorted(stored) == ['readme.txt', 'sub/a b (2).json.gz']


def test_gzip_in_place_converts_stragglers(tmp_path):
    target = tmp_path / 'target'
    target.mkdir()
    (target / 'x.json').write_bytes(b'{"a":1}')
    (target / '.hidden.json').write_bytes(b'{}')

    assert gz_store.gzip_in_place(target) == ['x.json.gz']
    assert gzip.decompress((target / 'x.json.gz').read_bytes()) == b'{"a":1}'
    assert not (target / 'x.json').exists()
    assert (target / '.hidden.json').exists()       # dotfiles are metadata, not replays


# --- build_manifest: archived check must see .gz storage ----------------------

def test_build_manifest_keeps_gz_stored_file_that_left_drive(tmp_path):
    root, prefix = tmp_path / 'replays', 'drive'
    (root / prefix).mkdir(parents=True)
    (root / prefix / 'gone.json.gz').write_bytes(gzip.compress(b'{}', mtime=0))
    manifest = root / '.sync-manifest.json'
    write_manifest(root, prefix, listing(('gone.json', 2, 't')))
    lst = tmp_path / 'listing.json'
    lst.write_text(json.dumps(listing(('kept.json', 2, 't'))))

    subprocess.run([sys.executable, str(SCRIPTS / 'build_manifest.py'), str(manifest),
                    str(root), 'r:', prefix, str(lst)], check=True, capture_output=True)

    files = {e['Path']: e for e in json.loads(manifest.read_text())['sources'][0]['files']}
    assert files['gone.json'].get('archived') is True
    assert 'kept.json' in files
