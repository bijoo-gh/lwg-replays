"""Gzip-at-rest helpers for the Drive sync.

Replays are stored as X.json.gz (about 8x smaller; GitHub Pages caps a site
at 1 GB). Drive still holds X.json, so a plain `rclone copy` would see every
file as missing and re-download the whole folder every run. Instead:

  plan   MANIFEST_ROOT PREFIX LISTING > NEED   Drive paths to download: not stored yet,
                                               or changed on Drive (Size/ModTime differ
                                               from the committed manifest)
  store  STAGING TARGET                        gzip downloaded *.json into TARGET as
                                               *.json.gz (mtime 0: byte-stable), copy
                                               anything else as-is, drop stale plain copies
  inplace TARGET                               gzip any plain *.json left in TARGET

Manifest Paths stay the Drive names (X.json); the indexer maps X.json.gz back.
The collection stays append-only: nothing here deletes a replay.
"""
import gzip
import json
import shutil
import sys
from pathlib import Path

GZ = '.gz'


def gzip_bytes(data: bytes) -> bytes:
    return gzip.compress(data, 9, mtime=0)


def stored_path(target: Path, drive_path: str) -> Path:
    """Where a Drive file lives in the collection."""
    p = target / drive_path
    return p.with_name(p.name + GZ) if p.name.endswith('.json') else p


def _previous_entries(manifest_root: Path, prefix: str) -> dict:
    manifest = manifest_root / '.sync-manifest.json'
    if not manifest.exists():
        return {}
    for src in json.loads(manifest.read_text(encoding='utf-8')).get('sources', []):
        if src.get('prefix') == prefix:
            return {e['Path']: e for e in src.get('files', [])}
    return {}


def plan(manifest_root: Path, prefix: str, listing: list) -> list:
    """Drive paths that must be downloaded."""
    target = manifest_root / prefix
    previous = _previous_entries(manifest_root, prefix)
    need = []
    for entry in listing:
        if entry.get('IsDir'):
            continue
        path = entry['Path']
        old = previous.get(path)
        if not stored_path(target, path).exists():
            need.append(path)
        elif old and (old.get('Size'), old.get('ModTime')) != (entry.get('Size'), entry.get('ModTime')):
            need.append(path)
    return sorted(need)


def store(staging: Path, target: Path) -> list:
    """Move downloaded files from staging into target; returns stored paths."""
    stored = []
    for src in sorted(p for p in staging.rglob('*') if p.is_file()):
        rel = src.relative_to(staging).as_posix()
        dest = stored_path(target, rel)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.name.endswith('.json' + GZ):
            dest.write_bytes(gzip_bytes(src.read_bytes()))
            plain = dest.with_name(dest.name[:-len(GZ)])
            if plain.exists():
                plain.unlink()
        else:
            shutil.copyfile(src, dest)
        stored.append(dest.relative_to(target).as_posix())
    return stored


def gzip_in_place(target: Path) -> list:
    """Gzip plain replays already in target (dotfiles are metadata; left alone)."""
    done = []
    for plain in sorted(target.rglob('*.json')):
        if plain.name.startswith('.'):
            continue
        gz = plain.with_name(plain.name + GZ)
        gz.write_bytes(gzip_bytes(plain.read_bytes()))
        plain.unlink()
        done.append(gz.relative_to(target).as_posix())
    return done


def main() -> None:
    cmd, args = (sys.argv[1], sys.argv[2:]) if len(sys.argv) > 1 else ('', [])
    if cmd == 'plan' and len(args) == 3:
        with open(args[2], 'r', encoding='utf-8') as f:
            listing = json.load(f)
        for path in plan(Path(args[0]), args[1], listing):
            print(path)
    elif cmd == 'store' and len(args) == 2:
        stored = store(Path(args[0]), Path(args[1]))
        print(f"stored {len(stored)} files", file=sys.stderr)
    elif cmd == 'inplace' and len(args) == 1:
        done = gzip_in_place(Path(args[0]))
        print(f"gzipped {len(done)} plain replays in place", file=sys.stderr)
    else:
        sys.exit(__doc__)


if __name__ == '__main__':
    main()
