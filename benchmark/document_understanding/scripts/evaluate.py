"""Run all four official OmniDocBench metrics in one isolated, audited run."""

import argparse
import datetime
import hashlib
import json
import math
import os
import subprocess
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    yaml = None

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "scripts"
IMAGE = "ghcr.io/zeng-weijun/omnidocbench-eval@sha256:6116ad72172e763b5c43e963d5efebf2093f2362b975f58156ce4f6c9142e617"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--gt",
        type=Path,
        default=ROOT / ".cache" / "OmniDocBench" / "test_data" / "OmniDocBench.json",
    )
    ap.add_argument("--pred", type=Path, required=True)
    ap.add_argument("--repo", type=Path, default=ROOT / ".cache" / "OmniDocBench")
    ap.add_argument("--runs", type=Path, default=ROOT / "runs")
    ap.add_argument("--name", default=datetime.datetime.now().strftime("%Y%m%d_%H%M%S"))
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--image", default=IMAGE)
    ap.add_argument(
        "--local",
        action="store_true",
        help="Requires working local TeX Live, ImageMagick, Ghostscript",
    )
    ap.add_argument("--prepare-only", action="store_true")
    args = ap.parse_args()
    args.gt, args.pred, args.repo = args.gt.resolve(), args.pred.resolve(), args.repo.resolve()
    gt = json.loads(args.gt.read_text())
    expected = [Path(p["page_info"]["image_path"]).stem + ".md" for p in gt]
    if len(set(expected)) != len(expected):
        ap.error("GT contains colliding prediction names")
    missing = [name for name in expected if not (args.pred / name).is_file()]
    if missing:
        ap.error(f"{len(missing)} predictions missing (e.g. {missing[:3]}); run inference first")
    run = (args.runs / args.name).resolve()
    run.mkdir(parents=True, exist_ok=False)
    local = args.local
    config = {
        "end2end_eval": {
            "metrics": {
                "text_block": {"metric": ["Edit_dist"]},
                "display_formula": {"metric": ["Edit_dist", "CDM"], "cdm_workers": args.workers},
                "table": {"metric": ["TEDS", "Edit_dist"], "teds_workers": args.workers},
                "reading_order": {"metric": ["Edit_dist"]},
            },
            "dataset": {
                "dataset_name": "end2end_dataset",
                "ground_truth": {"data_path": str(args.gt) if local else "/data/gt.json"},
                "prediction": {"data_path": str(args.pred) if local else "/data/pred"},
                "match_method": "quick_match",
                "match_workers": args.workers,
                "quick_match_truncated_timeout_sec": 300,
                "match_timeout_sec": 420,
                "timeout_fallback_max_chunk_span": 10,
                "timeout_fallback_order_penalty": 0.10,
            },
        }
    }
    (run / "eval.yaml").write_text(
        yaml.safe_dump(config, sort_keys=False) if yaml else json.dumps(config, indent=2)
    )
    manifest = {
        "status": "prepared",
        "gt_path": str(args.gt),
        "gt_sha256": sha(args.gt),
        "gt_pages": len(gt),
        "prediction_path": str(args.pred),
        "predictions": {name: sha(args.pred / name) for name in expected},
        "empty_predictions": [
            name for name in expected if not (args.pred / name).read_text().strip()
        ],
        "evaluator_commit": subprocess.check_output(
            ["git", "-C", str(args.repo), "rev-parse", "HEAD"], text=True
        ).strip(),
        "evaluator_sources": {
            str(p.relative_to(args.repo)): sha(p)
            for p in [args.repo / "pdf_validation.py", *sorted((args.repo / "src").rglob("*.py"))]
        },
        "config_sha256": sha(run / "eval.yaml"),
        "cdm_preflight_sha256": sha(SCRIPTS / "cdm_preflight.py"),
        "image": None if local else args.image,
    }

    def save():
        (run / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2))

    save()
    print("Run:", run, flush=True)
    if args.prepare_only:
        return 0
    env = os.environ.copy()
    if local:
        env["PYTHONPATH"] = str(args.repo)
        commands = [
            [sys.executable, str(SCRIPTS / "cdm_preflight.py")],
            [
                sys.executable,
                str(args.repo / "pdf_validation.py"),
                "--config",
                str(run / "eval.yaml"),
            ],
        ]
    else:
        manifest["status"] = "resolving_runtime"
        save()
        try:
            image_info = json.loads(
                subprocess.check_output(["docker", "image", "inspect", args.image], text=True)
            )[0]
        except subprocess.CalledProcessError:
            manifest["status"] = "failed"
            manifest["error"] = f"Docker image unavailable; run: docker pull {args.image}"
            save()
            raise
        manifest["image_id"] = image_info["Id"]
        manifest["image_digests"] = image_info.get("RepoDigests")
        base = [
            "docker",
            "run",
            "--rm",
            "--entrypoint",
            "bash",
            "-v",
            f"{args.repo}:/eval_repo:ro",
            "-v",
            f"{SCRIPTS}/cdm_preflight.py:/cdm_preflight.py:ro",
            "-v",
            f"{args.gt}:/data/gt.json:ro",
            "-v",
            f"{args.pred}:/data/pred:ro",
            "-v",
            f"{run}:/out",
            "-e",
            "PYTHONPATH=/eval_repo",
            "-e",
            "CDM_SAVE_VIS=0",
            "-w",
            "/out",
            image_info["Id"],
            "-c",
        ]
        commands = [
            base + ["python /cdm_preflight.py"],
            base + ["python /eval_repo/pdf_validation.py --config /out/eval.yaml"],
        ]
    stages = ("preflight", "evaluate")
    if len(commands) != len(stages):
        raise RuntimeError(f"expected {len(stages)} commands, got {len(commands)}")
    try:
        for stage, cmd in zip(stages, commands):  # noqa: B905  # length-checked above
            manifest["status"] = stage
            save()
            with (run / f"{stage}.log").open("w") as log:
                subprocess.run(
                    cmd, cwd=run, env=env, stdout=log, stderr=subprocess.STDOUT, check=True
                )
        # Detect input changes while the run was in flight.
        if sha(args.gt) != manifest["gt_sha256"] or any(
            sha(args.pred / n) != h for n, h in manifest["predictions"].items()
        ):
            raise RuntimeError("Input changed during evaluation")
        if any(
            sha(args.repo / name) != digest
            for name, digest in manifest["evaluator_sources"].items()
        ):
            raise RuntimeError("Evaluator source changed during evaluation")
        if (
            sha(run / "eval.yaml") != manifest["config_sha256"]
            or sha(SCRIPTS / "cdm_preflight.py") != manifest["cdm_preflight_sha256"]
        ):
            raise RuntimeError(
                "Evaluation configuration or CDM self-check changed during evaluation"
            )
        prefix = args.pred.name if local else "pred"
        result = json.loads(
            (run / "result" / f"{prefix}_quick_match_metric_result.json").read_text()
        )
        # These are the exact fields selected by the official result notebook.
        text = result["text_block"]["all"]["Edit_dist"]["ALL_page_avg"]
        table = result["table"]["page"]["TEDS"]["ALL"]
        table_structure = result["table"]["page"]["TEDS_structure_only"]["ALL"]
        formula = result["display_formula"]["page"]["CDM"]["ALL"]
        order = result["reading_order"]["all"]["Edit_dist"]["ALL_page_avg"]
        if not all(
            isinstance(value, (int, float)) and math.isfinite(value) and 0 <= value <= 1
            for value in (text, table, table_structure, formula, order)
        ):
            raise RuntimeError(
                "Official metric output contains a missing, non-finite, or out-of-range score"
            )
        manifest["scores"] = {
            "text_edit": text,
            "table_teds": table * 100,
            "table_teds_s": table_structure * 100,
            "formula_cdm": formula * 100,
            "reading_order_edit": order,
            "overall": ((1 - text) + table + formula) * 100 / 3,
        }
        official_summary = json.loads(
            (run / "result" / f"{prefix}_quick_match_run_summary.json").read_text()
        )
        if not math.isclose(
            manifest["scores"]["overall"],
            official_summary["notebook_metric_summary"]["overall_notebook"],
            abs_tol=1e-10,
        ):
            raise RuntimeError("Overall does not agree with the official notebook summary")
        manifest["status"] = "complete"
        print(json.dumps(manifest["scores"], indent=2), flush=True)
    except BaseException as exc:
        manifest["status"] = "failed"
        manifest["error"] = str(exc)
        raise
    finally:
        save()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
