"""Run an official evaluator on a directory of Markdown predictions."""

import argparse
import hashlib
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".cache"
IMAGE = "ghcr.io/zeng-weijun/omnidocbench-eval@sha256:6116ad72172e763b5c43e963d5efebf2093f2362b975f58156ce4f6c9142e617"
OMNI = "f133a71e9e91c3621c7ce8994200a7b394a06eb3"
PURE = "83b9782066e4e837b4cc1d93dd37b685f477b3bf"


def checkout(project, commit):
    dest = CACHE / project.split("/")[-1]
    if not dest.exists():
        with TemporaryDirectory(dir=CACHE) as tmp:
            repo = Path(tmp) / "repo"
            subprocess.run(
                [
                    "git",
                    "clone",
                    "--quiet",
                    "--no-checkout",
                    "https://github.com/" + project + ".git",
                    repo,
                ],
                check=True,
            )
            subprocess.run(["git", "-C", repo, "checkout", "--quiet", commit], check=True)
            repo.rename(dest)
    if (
        subprocess.check_output(["git", "-C", dest, "rev-parse", "HEAD"], text=True).strip()
        != commit
    ):
        raise SystemExit(f"Unexpected evaluator revision in {dest}")
    return dest


def asset(name, url, digest):
    dest = CACHE / name
    if not dest.exists():
        with TemporaryDirectory(dir=CACHE) as tmp:
            part = Path(tmp) / name
            subprocess.run(
                ["curl", "--fail", "--location", "--retry", "3", "--output", part, url], check=True
            )
            if hashlib.sha256(part.read_bytes()).hexdigest() != digest:
                raise SystemExit(f"Checksum mismatch: {name}")
            part.rename(dest)
    if hashlib.sha256(dest.read_bytes()).hexdigest() != digest:
        raise SystemExit(f"Checksum mismatch: {dest}")
    return dest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("track", choices=["omni", "clean", "digital", "real"])
    parser.add_argument("predictions", type=Path)
    args = parser.parse_args()
    pred = args.predictions.resolve()
    expected = 1651 if args.track == "omni" else 1475
    count = len(list(pred.glob("*.md")))
    if count != expected:
        parser.error(f"{args.track} requires {expected} Markdown files; found {count} in {pred}")
    CACHE.mkdir(exist_ok=True)
    subprocess.run(["docker", "info"], stdout=subprocess.DEVNULL, check=True)
    omni = checkout("opendatalab/OmniDocBench", OMNI)
    if subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True).returncode:
        subprocess.run(["docker", "pull", IMAGE], check=True)
    out = ROOT / "runs" / args.track / datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    if args.track == "omni":
        gt = asset(
            "OmniDocBench.json",
            "https://modelscope.cn/datasets/opendatalab/OmniDocBench/resolve/297ee5063d6ecc36fe14f3eb4f456607cc895f4a/OmniDocBench.json",
            "a45cd84b04ad8b793e775089640e6b681209abea33ead54c1828ddca35fae496",
        )
        subprocess.run(
            [
                sys.executable,
                ROOT / "scripts/evaluate.py",
                "--gt",
                gt,
                "--repo",
                omni,
                "--pred",
                pred,
                "--runs",
                out.parent,
                "--name",
                out.name,
                "--image",
                IMAGE,
            ],
            check=True,
        )
        scores = json.loads((out / "manifest.json").read_text())["scores"]
    else:
        # PureDocBench track: (1) invoke the official PureDocBench `export-omnidocbench`
        # command to transform predictions into the OmniDocBench config layout, then
        # (2) run the same pinned OmniDocBench evaluator image against that layout.
        # The ground-truth tarball is downloaded through asset() which SHA-256 verifies
        # bytes before they are extracted, so `tar -xzf` only ever runs against a
        # pinned digest.
        pure = checkout("zhihengli-casia/PureDocBench", PURE)
        archive = asset(
            "gt.tar.gz",
            "https://huggingface.co/datasets/zhihengli-casia/puredocbench/resolve/a062ddb8ac38909b9817ac9df735572b6da454f1/gt/puredocbench_gt_latest.tar.gz",
            "c3c2af291d4dfb5b8524784f7430e789954e152f1bd0b4cf4bda1d377cb253d3",
        )
        if not (CACHE / "gt").exists():
            with TemporaryDirectory(dir=CACHE) as tmp:
                # archive is a verified-on-disk file; extract only into a throwaway tmp.
                subprocess.run(["tar", "-xzf", archive, "-C", tmp], check=True)
                (Path(tmp) / "gt").rename(CACHE / "gt")
        out.mkdir(parents=True)
        subprocess.run(
            [
                sys.executable,
                "-m",
                "puredocbench",
                "export-omnidocbench",
                "--track",
                args.track,
                "--release-root",
                CACHE,
                "--manifest",
                pure / "manifests/release_manifest_candidate_1475.csv",
                "--pred-dir",
                pred,
                "--out-dir",
                out,
                "--strict",
                "--match-workers",
                "1",
            ],
            cwd=pure,
            check=True,
        )
        # Run OmniDocBench's pdf_validation for formula CDM rendering preflight; then
        # the full quick_match scoring runs as part of export-omnidocbench and writes
        # result/predictions_quick_match_run_summary.json.
        subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{out}:{out}",
                "-v",
                f"{omni}:/eval_repo:ro",
                "-e",
                "PYTHONPATH=/eval_repo",
                "-e",
                "CDM_SAVE_VIS=0",
                "-w",
                out,
                "--entrypoint",
                "python",
                IMAGE,
                "/eval_repo/pdf_validation.py",
                "--config",
                out / "omnidocbench_config.yaml",
            ],
            check=True,
        )
        summary = json.loads((out / "result/predictions_quick_match_run_summary.json").read_text())[
            "notebook_metric_summary"
        ]
        scores = {k: v["notebook_value"] for k, v in summary["metrics"].items()}
        scores["overall"] = summary["overall_notebook"]
    (out / "scores.json").write_text(json.dumps(scores, indent=2) + "\n")
    print(f"Overall {scores['overall']:.4f} | {out / 'scores.json'}")


if __name__ == "__main__":
    main()
