"""Immutable snapshot provenance for an executed Experience."""

from __future__ import annotations

import re
from typing import Any

_OID = re.compile(r"[0-9a-f]{40}")


def validate_exp_oid(value: Any) -> str:
    """Require an immutable OV snapshot commit, never a moving branch/ref."""
    if not isinstance(value, str) or not _OID.fullmatch(value):
        raise ValueError("exp_oid must be a 40-character lowercase snapshot commit OID")
    return value


def committed_exp_oid(snapshot: dict[str, Any]) -> str:
    if snapshot.get("ignored"):
        raise ValueError("Experience path is excluded from snapshots")
    return validate_exp_oid(snapshot.get("commit_oid"))


def experience_oid(execution: dict[str, Any], case_name: str) -> str | None:
    """Return recorded provenance; absent/empty values need baseline resolution."""
    if not isinstance(execution, dict):
        raise ValueError("experience_execution must be a mapping of Experience snapshots")
    oids = set()
    for uri, snapshot in execution.items():
        if not isinstance(uri, str) or not isinstance(snapshot, dict):
            raise ValueError("experience_execution must contain Experience snapshot objects")
        name = snapshot.get("experience_name") or uri.rsplit("/", 1)[-1].removesuffix(".md")
        if name == case_name and snapshot.get("exp_oid") not in (None, ""):
            oids.add(validate_exp_oid(snapshot["exp_oid"]))
    if len(oids) > 1:
        raise ValueError(f"Experience {case_name} changed OID within one execution")
    return next(iter(oids), None)


def trajectory_exp_oid(metadata: dict[str, Any]) -> str | None:
    recorded = experience_oid(metadata.get("experience_execution") or {}, metadata["case_name"])
    baseline = metadata.get("experience_baseline")
    if "experience_baseline" in metadata:
        if (
            not isinstance(baseline, dict)
            or baseline.get("source") != "current_fallback"
            or "exp_oid" not in baseline
        ):
            raise ValueError("Invalid inferred Experience baseline")
        inferred = baseline["exp_oid"]
        if inferred is not None:
            validate_exp_oid(inferred)
        if recorded is not None and recorded != inferred:
            raise ValueError("Recorded Experience OID conflicts with inferred baseline")
        return recorded or inferred
    return recorded


async def resolve_trajectory_baselines(
    records: list[tuple[str, dict[str, Any]]], viking_fs: Any, ctx: Any
) -> None:
    """Freeze one current snapshot per unresolved Case before grouping/chunking.

    Keep the inferred learning baseline separate from historical execution facts.
    A resolved empty baseline is pinned too, so later writes cannot change it.
    """
    missing: dict[str, list[dict[str, Any]]] = {}
    for uri, metadata in records:
        oid = trajectory_exp_oid(metadata)
        if oid is None and "experience_baseline" not in metadata:
            missing.setdefault(uri, []).append(metadata)
    for uri, members in missing.items():
        if viking_fs is None:
            raise RuntimeError("VikingFS is required to resolve a missing Experience version")
        oid = None
        if await viking_fs.exists(uri, ctx=ctx):
            snapshot = await viking_fs.commit(
                message="Infer missing Trajectory Experience baseline", paths=[uri], ctx=ctx
            )
            oid = committed_exp_oid(snapshot)
        for metadata in members:
            metadata["experience_baseline"] = {"exp_oid": oid, "source": "current_fallback"}
