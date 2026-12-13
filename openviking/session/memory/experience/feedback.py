# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Action-level observations and system-owned Experience feedback."""

from __future__ import annotations

import re
from copy import deepcopy
from typing import Any

import yaml

from openviking.session.archive_store import is_storage_not_found
from openviking.session.memory.dataclass import MemoryFile, ResolvedOperation, ResolvedOperations
from openviking.session.memory.experience.dag import TellAgent, clip_evidence_summary
from openviking.session.memory.utils.json_parser import JsonUtils
from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
from openviking_cli.utils.config.memory_config import ActionFeedbackConfig

_COUNTS = ("useful_count", "not_useful_count", "unscored_count")


def injected_actions(execution: dict[str, Any]) -> list[dict[str, Any]]:
    """Group actually delivered instructions by Experience and stable slot name."""
    groups = []
    for uri, snapshot in sorted(execution.items()):
        actions: dict[str, dict[str, Any]] = {}
        for item in snapshot.get("delivered_advice") or []:
            if not isinstance(item, dict):
                continue
            slot, text = item.get("slot_name"), item.get("instruction")
            if (
                not isinstance(slot, str)
                or not slot
                or not isinstance(text, str)
                or not text.strip()
            ):
                continue
            text = text.strip()
            action = actions.setdefault(slot, {"slot_name": slot, "instructions": []})
            if text not in action["instructions"]:
                action["instructions"].append(text)
        if actions:
            groups.append({"experience_uri": uri, "actions": list(actions.values())})
    return groups


def normalize_action_scores(value: Any, supplied: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Bind best-effort assessments only to supplied Experience/slot pairs."""
    if isinstance(value, str):
        try:
            value = yaml.safe_load(value)
        except (yaml.YAMLError, RecursionError):
            # Models often leave unescaped quotes inside JSON evidence; repair before dropping all.
            try:
                value = JsonUtils.loads(value)
            except (ValueError, RecursionError):
                value = []
    results = {
        group["experience_uri"]: {
            action["slot_name"]: {"slot_name": action["slot_name"], "evidence": ""}
            for action in group["actions"]
        }
        for group in supplied
    }
    seen = set()
    for group in value if isinstance(value, list) else []:
        if not isinstance(group, dict):
            continue
        uri = group.get("experience_uri")
        if (
            not isinstance(uri, str)
            or uri not in results
            or not isinstance(group.get("actions"), list)
        ):
            continue
        for item in group["actions"]:
            if not isinstance(item, dict):
                continue
            slot = item.get("slot_name")
            if not isinstance(slot, str) or slot not in results[uri]:
                continue
            key = (uri, slot)
            if key in seen:
                results[uri][slot] = {"slot_name": slot, "evidence": ""}
                continue
            seen.add(key)
            evidence = item.get("evidence")
            if not isinstance(evidence, str) or not evidence.strip():
                continue
            result = {"slot_name": slot, "evidence": evidence.strip()}
            score = item.get("score")
            if type(score) in (int, float) and score in (-1, 1):
                result["score"] = int(score)
            results[uri][slot] = result
    return [
        {"experience_uri": uri, "actions": list(actions.values())}
        for uri, actions in results.items()
    ]


def _feedback_state(value: Any) -> dict[str, Any]:
    if value is None:
        return {"schema_version": 2, "actions": {}}
    if (
        not isinstance(value, dict)
        or type(value.get("schema_version")) is not int
        or value["schema_version"] != 2
        or not isinstance(value.get("actions"), dict)
    ):
        raise ValueError(
            "Invalid system-owned action_feedback; expected schema_version=2 (slot_name keys)"
        )
    for key, item in value["actions"].items():
        if (
            not isinstance(key, str)
            or not key
            or not isinstance(item, dict)
            or any(type(item.get(name)) is not int or item[name] < 0 for name in _COUNTS)
            or sum(item[name] for name in _COUNTS) == 0
            or not isinstance(item.get("examples"), dict)
        ):
            raise ValueError("Invalid system-owned action_feedback counters or identity")
        for label, example in item["examples"].items():
            if (
                label not in {"useful", "not_useful", "unscored"}
                or not isinstance(example, dict)
                or not isinstance(example.get("trajectory_uri"), str)
                or not isinstance(example.get("evidence"), str)
            ):
                raise ValueError("Invalid system-owned action_feedback evidence")
    return {"schema_version": 2, "actions": deepcopy(value["actions"])}


_TRACE_LINE_RE = re.compile(r'^[ \t]*\(set-info :trace-\S+ ".*"\)[ \t]*(?:\n|$)', re.M)
_MAX_REFUTED = 8  # ponytail: oldest dead ends are not evicted; Z3 region merge can compact later


def _merge_feedback(a: dict[str, Any] | None, b: dict[str, Any]) -> dict[str, Any]:
    if a is None:
        return b
    return {
        **{name: a[name] + b[name] for name in _COUNTS},
        "examples": {**a["examples"], **b["examples"]},
    }


def _trace_text(item: dict[str, Any]) -> str:
    parts = [" / ".join(f"{name.removesuffix('_count')} {item[name]}" for name in _COUNTS)]
    for label in ("not_useful", "useful"):
        evidence = item["examples"].get(label, {}).get("evidence", "")
        if evidence:
            clipped = clip_evidence_summary("action_feedback", " ".join(evidence.split()), 160)
            parts.append(f"{label}: {clipped}".replace("\n", " "))
    return " | ".join(parts)


def sync_experience_history(value: Any, before: str, after: str) -> tuple[str, dict[str, Any] | None]:
    """Keep feedback across rewrites: failed old routes become :refuted- entries; footprints become :trace-."""
    if value is None:
        return after, value
    from openviking.session.memory.experience.smt import (
        _encode_smt_string,
        _normalize_raw_source,
        compile_smt_dag,
        refuted_rule_snippet,
    )

    state = _feedback_state(value)
    after = _TRACE_LINE_RE.sub("", _normalize_raw_source(after)).rstrip()
    before = _TRACE_LINE_RE.sub("", _normalize_raw_source(before)).rstrip()
    cur = compile_smt_dag(after)
    if before != after and state["actions"]:
        prev = compile_smt_dag(before).action_slots()
        kept: dict[str, dict[str, Any]] = {}
        for slot, item in state["actions"].items():
            now = cur.action_slots()
            if slot in cur.refuted or (slot in prev and slot in now and prev[slot] == now[slot]):
                kept[slot] = _merge_feedback(kept.get(slot), item)
                continue
            provider = prev.get(slot, (None,))[0]
            if not isinstance(provider, TellAgent) or item["not_useful_count"] == 0:
                continue
            name = next((n for n, t in cur.refuted.items() if t == provider.instruction), None)
            if name is None:
                if len(cur.refuted) >= _MAX_REFUTED:
                    continue
                name = f"{slot}_refuted"
                n = 2
                while re.search(rf"(?<![\w-]){re.escape(name)}(?![\w-])", after):
                    name, n = f"{slot}_refuted_{n}", n + 1
                snippet = refuted_rule_snippet(before, after, slot, name, provider.instruction)
                if snippet is None:
                    continue
                after = f"{after}\n{snippet}"
                cur = compile_smt_dag(after)
            kept[name] = _merge_feedback(kept.get(name), item)
        state["actions"] = kept
    traces = [
        f"(set-info :trace-{name} {_encode_smt_string(_trace_text(state['actions'][name]))})"
        for name in [*cur.action_slots(), *cur.refuted]
        if name in state["actions"]
    ]
    return ("\n".join([after, *traces]) if traces else after), state


def action_feedback_for_content(
    value: Any, content: str, *, config: ActionFeedbackConfig | None = None
) -> dict[str, list[dict[str, str]]]:
    """Group current slots by historical feedback ratios without changing cumulative counts."""
    if value is None:
        return {}
    from openviking.session.memory.experience.smt import compile_smt_dag

    config = config if config is not None else ActionFeedbackConfig()
    state = _feedback_state(value)
    if not state["actions"]:
        return {}
    dag = compile_smt_dag(content)
    groups: dict[str, list[tuple[float, dict[str, str]]]] = {"unchanged": [], "revise": []}
    for slot_name in dag.action_slots():
        item = state["actions"].get(slot_name)
        if item is None:
            continue
        total = item["useful_count"] + item["not_useful_count"]
        if total < config.min_samples:
            continue
        positive = item["useful_count"] / total
        negative = item["not_useful_count"] / total
        # Never issue contradictory instructions if configurable thresholds overlap.
        if negative >= config.revise_min_ratio:
            group, label, polarity, ratio = "revise", "not_useful", "negative", negative
        elif positive >= config.unchanged_min_ratio:
            group, label, polarity, ratio = "unchanged", "useful", "positive", positive
        else:
            continue
        evidence = item["examples"].get(label, {}).get("evidence", "")
        groups[group].append(
            (
                ratio,
                {
                    "slot_name": slot_name,
                    "feedback": f"{polarity} {ratio:.1%} ({item[label + '_count']}/{total})",
                    "evidence": clip_evidence_summary(
                        "action_feedback", " ".join(evidence.split()), 160
                    ).replace("\n", " "),
                },
            )
        )
    return {
        group: [
            item
            for _, item in sorted(items, key=lambda pair: (-pair[0], pair[1]["slot_name"]))[
                : config.max_per_group
            ]
        ]
        for group, items in groups.items()
        if items
    }


async def record_experience_feedback_stats(
    trajectory: MemoryFile,
    *,
    registry: Any,
    viking_fs: Any,
    ctx: Any,
    commit_source: str | None = None,
) -> dict[str, list[str]]:
    """Accumulate feedback and mark the Trajectory processed under a shared write lock.

    Cached/concurrent calls skip completed Trajectories without an unbounded Experience
    ledger. Counters and the completion marker are separate writes: a retry after a
    partial write can count feedback again. A deleted Experience is never recreated.
    """
    from openviking.session.memory.memory_updater import MemoryUpdater
    from openviking.session.memory.streaming_memory_updater import _acquire_stable_operation_lease

    result: dict[str, list[str]] = {"updated_uris": [], "skipped_uris": []}
    scores = trajectory.extra_fields.get("action_scores", [])
    if not isinstance(scores, list):
        raise ValueError("Invalid persisted action_scores: expected Experience groups")
    if not scores:
        return result
    if not trajectory.uri or MemoryUpdater.memory_type_from_uri(trajectory.uri) != "trajectories":
        raise ValueError("Invalid action feedback Trajectory")
    grouped: dict[str, dict[str, dict[str, Any]]] = {}
    for group in scores:
        if (
            not isinstance(group, dict)
            or not isinstance(group.get("experience_uri"), str)
            or MemoryUpdater.memory_type_from_uri(group["experience_uri"]) != "experiences"
            or not isinstance(group.get("actions"), list)
            or not group["actions"]
        ):
            raise ValueError(
                "Invalid persisted action_scores: expected experience_uri/actions groups"
            )
        uri = group["experience_uri"]
        if uri in grouped:
            raise ValueError("Duplicate action_scores Experience group")
        actions = grouped[uri] = {}
        for action in group["actions"]:
            if (
                not isinstance(action, dict)
                or not isinstance(action.get("slot_name"), str)
                or not action["slot_name"]
                or not isinstance(action.get("evidence"), str)
                or (
                    "score" in action
                    and (
                        type(action["score"]) not in (int, float) or action["score"] not in (-1, 1)
                    )
                )
            ):
                raise ValueError("Invalid persisted action_scores item")
            slot = action["slot_name"]
            if slot in actions:
                raise ValueError("Duplicate action_scores slot_name in one Experience")
            actions[slot] = action
    operations = ResolvedOperations(
        upsert_operations=[
            ResolvedOperation(memory_type="experiences", uris=[uri], memory_fields={})
            for uri in sorted(grouped)
        ]
        + [ResolvedOperation(memory_type="trajectories", uris=[trajectory.uri], memory_fields={})],
        delete_file_contents=[],
        errors=[],
    )
    lease = await _acquire_stable_operation_lease(operations, viking_fs, ctx)
    if lease is None:
        raise RuntimeError("Experience feedback requires a write-set pathlock")
    try:
        latest_raw = await viking_fs.read_file(trajectory.uri, ctx=ctx)
        latest = MemoryFileUtils.read(latest_raw, uri=trajectory.uri)
        if commit_source and (latest.extra_fields.get('_observation_source') != commit_source or latest.extra_fields.get('action_scores') != scores):
            raise ValueError('Stored trajectory does not match feedback source')
        update_state = latest.extra_fields.get("experience_update") or {}
        if not isinstance(update_state, dict):
            raise ValueError("Invalid Trajectory experience_update metadata")
        if update_state.get("feedback_recorded") is True:
            result["skipped_uris"] = sorted(grouped)
            return result
        for operation in operations.upsert_operations[:-1]:
            uri = operation.uris[0]
            actions = grouped[uri]
            try:
                raw = await viking_fs.read_file(uri, ctx=ctx)
            except Exception as exc:
                if not is_storage_not_found(exc):
                    raise
                result["skipped_uris"].append(uri)
                continue
            previous = MemoryFileUtils.read(raw, uri=uri)
            state = _feedback_state(previous.extra_fields.get("action_feedback"))
            for action in actions.values():
                item = state["actions"].setdefault(
                    action["slot_name"], {**dict.fromkeys(_COUNTS, 0), "examples": {}}
                )
                label = {1: "useful", -1: "not_useful"}.get(action.get("score"), "unscored")
                item[f"{label}_count"] += 1
                if action["evidence"]:
                    item["examples"][label] = {
                        "trajectory_uri": trajectory.uri,
                        "evidence": clip_evidence_summary(
                            "action_feedback", action["evidence"], 1000
                        ),
                    }
            operation.memory_fields = {"action_feedback": state}
            operation.old_memory_file_content = previous
            updater = MemoryUpdater(registry=registry, transaction_handle=lease)
            updater._viking_fs = viking_fs
            if commit_source:
                from openviking.session.memory.recoverable_effect import publish_effect

                async def render():
                    [(target, candidate)] = await updater._prepare_upsert(operation, ctx)
                    if target != uri:
                        raise ValueError('Feedback target changed')
                    return candidate

                saved = await publish_effect(viking_fs, uri, source=commit_source, effect=actions,
                                             previous=raw, render=render, ctx=ctx, lease=lease)
                result['skipped_uris' if saved == raw else 'updated_uris'].append(uri)
                continue
            updated = await updater.apply_operations(
                ResolvedOperations(
                    upsert_operations=[operation], delete_file_contents=[], errors=[]
                ),
                ctx,
            )
            if updated.errors:
                raise RuntimeError(f"Experience feedback update failed: {updated.errors}")
            result["updated_uris"].append(uri)
        latest.extra_fields["experience_update"] = {**update_state, "feedback_recorded": True}
        if commit_source:
            await viking_fs._publish_local_document(latest.uri, MemoryFileUtils.write(latest), expected=latest_raw, ctx=ctx, lease_ref=lease)
        else:
            await viking_fs.write_file(
                latest.uri, MemoryFileUtils.write(latest), ctx=ctx, lease_ref=lease
            )
    finally:
        await viking_fs._async_agfs.pathlock_release(lease)
    return result
