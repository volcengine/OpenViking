#!/usr/bin/env python3
"""Move one compile-graph node's files between OpenViking and a local directory.

    python3 node_io.py pull --manifest <uri> --dir ./node [--ov ov]
    python3 node_io.py push --manifest <uri> --dir ./node [--ov ov]

`pull` reads the node's manifest and downloads every input under <dir>/in. `push` uploads
what the node wrote under <dir>/out to the manifest's output URI. A node's output is
another node's input, never a reader's document, so `push` asks OpenViking to skip
semantic and vector processing.

Exit status is 0 only when every file was transferred.
"""

import argparse
import concurrent.futures
import json
import subprocess
import sys
from pathlib import Path

from _common import atomic_write, with_retries

PULL_WORKERS = 8


def run_ov(command: list, ov: str) -> tuple:
    result = subprocess.run([ov] + command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    return result.returncode, result.stdout.decode("utf-8", "replace"), result.stderr.decode("utf-8", "replace")


def read_manifest(ov: str, uri: str) -> dict:
    code, out, err = with_retries(lambda: run_ov(["read", uri], ov))
    if code != 0:
        raise SystemExit(f"node_io: cannot read the node manifest {uri}: {(err or out).strip()[:400]}")
    start = out.find("{")
    manifest = json.loads(out[start:]) if start != -1 else json.loads(out)
    for field in ("input_dir", "output_dir"):
        if not manifest.get(field):
            raise SystemExit(f"node_io: the node manifest has no {field}")
    return manifest


def pull(ov: str, uri: str, directory: Path) -> int:
    manifest = read_manifest(ov, uri)
    entries = manifest.get("inputs") or []
    if not entries:
        raise SystemExit("node_io: the node manifest lists no inputs")
    target = directory / "in"

    def fetch(rel: str) -> tuple:
        path = target / rel
        code, out, err = with_retries(lambda: run_ov(["read", f"{manifest['input_dir'].rstrip('/')}/{rel}"], ov))
        if code != 0:
            return rel, (err or out).strip()[:300]
        atomic_write(path, out)
        return rel, ""

    failed = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(PULL_WORKERS, len(entries)))) as pool:
        for rel, error in pool.map(fetch, entries):
            if error:
                failed.append((rel, error))
    atomic_write(target / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    if failed:
        for rel, error in failed:
            print(f"node_io: could not download {rel}: {error}", file=sys.stderr)
        return 1
    (directory / "out").mkdir(parents=True, exist_ok=True)
    print(f"node_io: pulled {len(entries)} input(s) to {target.as_posix()}")
    return 0


def push(ov: str, uri: str, directory: Path) -> int:
    manifest = read_manifest(ov, uri)
    source = directory / "out"
    files = sorted(path for path in source.rglob("*") if path.is_file()) if source.is_dir() else []
    if not files:
        print("node_io: nothing was written under out/", file=sys.stderr)
        return 1
    base = manifest["output_dir"].rstrip("/")
    written, failed = 0, 0
    for path in files:
        rel = path.relative_to(source).as_posix()
        command = [ov, "write", f"{base}/{rel}", "--from-file", str(path), "--mode", "replace"]
        code, out, err = with_retries(lambda: run_ov(command[1:] + ["--defer-processing"], ov))
        if code != 0 and "defer-processing" in (err or out):
            # An older CLI without the flag: staging is not indexed by raw writes anyway.
            code, out, err = with_retries(lambda: run_ov(command[1:], ov))
        if code != 0:
            failed += 1
            print(f"node_io: could not upload {rel}: {(err or out).strip()[:300]}", file=sys.stderr)
        else:
            written += 1
    print(f"node_io: uploaded {written} file(s) to {base}, {failed} failed")
    return 1 if failed else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("pull", "push"):
        command = sub.add_parser(name)
        command.add_argument("--manifest", required=True, help="the node's manifest URI")
        command.add_argument("--dir", type=Path, required=True, help="local node directory")
        command.add_argument("--ov", default="ov")
    args = parser.parse_args()
    if args.command == "pull":
        return pull(args.ov, args.manifest, args.dir)
    return push(args.ov, args.manifest, args.dir)


if __name__ == "__main__":
    sys.exit(main())
