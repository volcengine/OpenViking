# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Stage checkpoints for resuming a batch train/eval run in place.

A checkpoint records state only: the completed stage's report plus the
identity of the live Experience state it left behind. It never copies the
OpenViking data directory; resuming continues on that live data.

Stages: ``baseline`` (epoch -1), then per epoch ``train`` (rollouts, Session
commits and Experience learning) and ``eval`` (the per-epoch eval).
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from typing import Any

from openviking.session.train.components.reporter import NoopPipelineLifecycleHook
from openviking_cli.exceptions import NotFoundError

CHECKPOINT_VERSION = 1
# Parameters that change what a stage means; concurrency/timeouts/epochs may change on resume.
IDENTITY_KEYS = (
    "train_index",
    "eval_index",
    "eval_split",
    "trials",
    "train_trials",
    "max_iterations",
    "keep_default_tools",
    "eval_each_epoch",
)
_EVENT_ENVELOPE_KEYS = {
    "time",
    "sequence",
    "event",
    "stage",
    "run_id",
    "run_timestamp",
    "dataset",
    "domain",
}
_GIT_KEYS = ("commit", "branch", "dirty", "worktree_fingerprint", "error")


def config_identity(dataset: str, domain: str, parameters: dict[str, Any]) -> dict[str, Any]:
    identity = {"dataset": dataset, "domain": domain}
    identity.update({key: parameters.get(key) for key in IDENTITY_KEYS})
    # JSON round-trip so tuples/lists from config and run_metadata.json compare equal.
    return json.loads(json.dumps(identity))


def fingerprint(value: Any) -> str:
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(raw.encode("utf-8")).hexdigest()


def compact_git(git: dict[str, Any] | None) -> dict[str, Any]:
    return {key: (git or {}).get(key) for key in _GIT_KEYS if key in (git or {})}


async def policy_state(
    client: Any, root_uri: str, *, snapshot_message: str | None = None
) -> dict[str, Any]:
    """Fingerprint live Experience content; optionally pin it as a snapshot commit.

    Hidden files (.abstract.md/.overview.md, regenerated asynchronously) and
    memory metadata (``read`` strips it) are excluded so only policy content counts.
    """
    state: dict[str, Any] = {"root_uri": root_uri, "fingerprint": None, "file_count": None}
    try:
        try:
            entries = await client.ls(root_uri, recursive=True, node_limit=100000)
        except NotFoundError:
            entries = []  # nothing learned yet
        files: list[list[str]] = []
        for entry in entries or []:
            if not isinstance(entry, dict) or entry.get("isDir") or entry.get("is_dir"):
                continue
            uri = str(entry.get("uri") or "")
            if not uri or uri.rsplit("/", 1)[-1].startswith("."):
                continue
            content = await client.read(uri)
            files.append([uri, sha256(str(content).encode("utf-8")).hexdigest()])
        files.sort()
        state.update(fingerprint=fingerprint(files), file_count=len(files))
    except Exception as exc:  # never kill a multi-hour run over a checkpoint read
        state["error"] = f"{type(exc).__name__}: {exc}"
        return state
    if snapshot_message is not None:
        try:
            result = await client.git_commit(message=snapshot_message, paths=[root_uri])
            state["experience_oid"] = (result or {}).get("commit_oid")
        except Exception as exc:
            state["experience_oid"] = None
            state["experience_oid_error"] = f"{type(exc).__name__}: {exc}"
    return state


def checkpoint_dir(run_dir: Path) -> Path:
    return run_dir / "checkpoints"


def checkpoint_name(seq: int, epoch: int, stage: str) -> str:
    return f"{seq:03d}_{epoch}_{stage}.json"


def list_checkpoints(run_dir: Path) -> list[Path]:
    root = checkpoint_dir(run_dir)
    if not root.is_dir():
        return []
    return sorted(root.glob("[0-9][0-9][0-9]*_*.json"), key=lambda p: int(p.name.split("_")[0]))


def write_checkpoint(run_dir: Path, payload: dict[str, Any]) -> Path:
    path = checkpoint_dir(run_dir) / checkpoint_name(
        payload["seq"], payload["epoch"], payload["stage"]
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2, default=str), encoding="utf-8")
    os.replace(tmp, path)
    return path


def load_chain(run_dir: Path, checkpoint: str | None = None) -> list[dict[str, Any]]:
    """Return checkpoints from the first stage up to the selected one (default: latest)."""
    available = list_checkpoints(run_dir)
    if not available:
        raise FileNotFoundError(f"no checkpoints in {checkpoint_dir(run_dir)}")
    if checkpoint in (None, "", "latest"):
        selected = available[-1]
    else:
        selected = Path(checkpoint)
        if not selected.is_absolute() and not selected.exists():
            selected = checkpoint_dir(run_dir) / selected
        if not selected.is_file():
            raise FileNotFoundError(f"checkpoint not found: {checkpoint}")
    chain: list[dict[str, Any]] = []
    current: Path | None = selected
    while current is not None:
        payload = json.loads(current.read_text(encoding="utf-8"))
        if payload.get("checkpoint_version") != CHECKPOINT_VERSION:
            raise ValueError(f"unsupported checkpoint version in {current}")
        payload["_path"] = str(current)
        chain.append(payload)
        parent = payload.get("parent")
        current = checkpoint_dir(run_dir) / parent if parent else None
    chain.reverse()
    chain[-1]["_is_latest"] = Path(chain[-1]["_path"]).name == available[-1].name
    return chain


def next_seq(run_dir: Path) -> int:
    available = list_checkpoints(run_dir)
    return int(available[-1].name.split("_")[0]) + 1 if available else 1


def resume_point(last: dict[str, Any], *, eval_each_epoch: bool) -> tuple[int, bool]:
    """(start_epoch, skip_train_of_start_epoch) for the stage after ``last``."""
    if last["stage"] == "baseline":
        return 0, False
    if last["stage"] == "train" and eval_each_epoch:
        return int(last["epoch"]), True
    return int(last["epoch"]) + 1, False


def chain_reports(
    chain: list[dict[str, Any]],
) -> tuple[bool, dict[str, Any] | None, list[dict[str, Any]], list[dict[str, Any]]]:
    """(baseline_done, baseline_report, train_reports, epoch_eval_reports)."""
    # Any checkpoint implies the baseline stage is behind us (it may have been skipped).
    baseline_done = bool(chain)
    baseline: dict[str, Any] | None = None
    train: list[dict[str, Any]] = []
    evals: list[dict[str, Any]] = []
    for item in chain:
        if item["stage"] == "baseline":
            baseline = item.get("report")
        elif item["stage"] == "train" and item.get("report") is not None:
            train.append(item["report"])
        elif item["stage"] == "eval" and item.get("report") is not None:
            evals.append(item["report"])
    return baseline_done, baseline, train, evals


def last_event_sequence(events_path: Path) -> int:
    last = ""
    if events_path.exists():
        with events_path.open(encoding="utf-8") as handle:
            for line in handle:
                if line.strip():
                    last = line
    return int(json.loads(last).get("sequence") or 0) if last else 0


def bootstrap_from_events(
    run_dir: Path,
    events_path: Path,
    *,
    identity: dict[str, Any],
    baseline_event: str,
    epoch_eval_event: str,
) -> list[Path]:
    """Derive checkpoints for a run recorded before checkpoints existed.

    Derived checkpoints carry no policy state (``policy: null``): the live
    Experience content cannot be verified against them. Train reports lose
    ``commit_results`` (events only kept commit trace/task ids).
    """
    stages: list[tuple[int, str, dict[str, Any] | None]] = []
    git: dict[str, Any] = {}
    with events_path.open(encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            event = json.loads(line)
            name = event.get("event")
            if name == "run_start":
                git = compact_git(event.get("git"))
                stages = []
            elif name == "baseline_cache_hit":
                cache_path = Path(str(event.get("baseline_cache_path") or ""))
                report = None
                if cache_path.is_file():
                    report = json.loads(cache_path.read_text(encoding="utf-8")).get("report")
                    report = {**report, "baseline_cache_hit": True}
                stages.append((-1, "baseline", report))
            elif name == baseline_event:
                stages.append((-1, "baseline", _report_from_event(event)))
            elif name == "train_result":
                stages.append((int(event["epoch"]), "train", _report_from_event(event)))
            elif name == epoch_eval_event and event.get("training") is False:
                stages.append((int(event["epoch"]), "eval", _report_from_event(event)))
    written: list[Path] = []
    parent: str | None = None
    for seq, (epoch, stage, report) in enumerate(stages, start=1):
        path = write_checkpoint(
            run_dir,
            {
                "checkpoint_version": CHECKPOINT_VERSION,
                "seq": seq,
                "epoch": epoch,
                "stage": stage,
                "parent": parent,
                "source": "events",
                "created_at": datetime.now(timezone.utc).isoformat(),
                "report": report,
                "policy": None,
                "git": git,
                "config": identity,
                "config_fingerprint": fingerprint(identity),
            },
        )
        parent = path.name
        written.append(path)
    return written


def _report_from_event(event: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in event.items() if key not in _EVENT_ENVELOPE_KEYS}


class CheckpointRecorder(NoopPipelineLifecycleHook):
    """Write one checkpoint per completed stage; registered last among train hooks."""

    def __init__(
        self,
        run_dir: Path,
        *,
        client: Any,
        policy_root_uri: str,
        git: dict[str, Any],
        identity: dict[str, Any],
        parent: str | None = None,
    ) -> None:
        self.run_dir = run_dir
        self.client = client
        self.policy_root_uri = policy_root_uri
        self.git = compact_git(git)
        self.identity = identity
        self.parent = parent
        self.seq = next_seq(run_dir)

    async def record(self, *, epoch: int, stage: str, report: dict[str, Any] | None) -> Path:
        name = checkpoint_name(self.seq, epoch, stage)
        policy = await policy_state(
            self.client,
            self.policy_root_uri,
            snapshot_message=f"train checkpoint {self.run_dir.name}/{name}",
        )
        path = write_checkpoint(
            self.run_dir,
            {
                "checkpoint_version": CHECKPOINT_VERSION,
                "seq": self.seq,
                "epoch": epoch,
                "stage": stage,
                "parent": self.parent,
                "source": "pipeline",
                "created_at": datetime.now(timezone.utc).isoformat(),
                "report": report,
                "policy": policy,
                "git": self.git,
                "config": self.identity,
                "config_fingerprint": fingerprint(self.identity),
            },
        )
        self.parent = path.name
        self.seq += 1
        return path

    async def on_train_report(self, *, report: dict[str, Any], context: Any) -> None:
        await self.record(epoch=_epoch(report, context), stage="train", report=report)

    async def on_eval_report(self, *, label: str, report: dict[str, Any], context: Any) -> None:
        del label  # only per-epoch evals run with this hook attached
        await self.record(epoch=_epoch(report, context), stage="eval", report=report)


def _epoch(report: dict[str, Any], context: Any) -> int:
    metadata = getattr(context, "execution_metadata", {}) or {}
    return int(metadata.get("epoch", report.get("epoch", 0)))
