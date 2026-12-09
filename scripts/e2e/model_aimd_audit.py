#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Export every AIMD window event from a real OpenViking HTTP run."""

import argparse
import csv
import json
import re
import shlex
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path

CST = timezone(timedelta(hours=8))
FIELDS = (
    "timestamp_utc",
    "timestamp_cst",
    "elapsed_seconds",
    "event",
    "role",
    "model_name",
    "provider",
    "epoch",
    "request_epoch",
    "old_limit",
    "new_limit",
    "reason",
    "rate_type",
    "provider_code",
    "requeue_count",
    "cooldown_seconds",
    "success_credit",
    "last_rate_type",
    "last_provider_code",
    "source_line",
)


def parse_event(line, number):
    message_match = re.search(r'\bmessage=("(?:\\.|[^"\\])*")', line)
    if message_match:
        message = json.loads(message_match[1])
    else:
        start = line.find("model_aimd event=")
        message = line[start:] if start >= 0 else ""
    if not message.startswith("model_aimd event="):
        return None
    timestamp = re.search(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z", line)
    if not timestamp:
        raise ValueError(f"Window event at line {number} has no timestamp")
    values = dict(token.split("=", 1) for token in shlex.split(message) if "=" in token)
    when = datetime.fromisoformat(timestamp[0].replace("Z", "+00:00"))
    row = {key: values.get(key, "") for key in FIELDS}
    row.update(
        timestamp_utc=when.isoformat(timespec="milliseconds"),
        timestamp_cst=when.astimezone(CST).isoformat(timespec="milliseconds"),
        source_line=number,
    )
    for key in (
        "epoch",
        "request_epoch",
        "old_limit",
        "new_limit",
        "success_credit",
        "requeue_count",
    ):
        if row[key] != "":
            row[key] = int(row[key])
    if row["cooldown_seconds"] != "":
        row["cooldown_seconds"] = float(row["cooldown_seconds"])
    return row


def cell(value):
    return str(value).replace("|", "\\|").replace("\n", " ").replace("\r", " ")


def export(log, start_line, prefix, task_path=None):
    task = None
    if task_path:
        raw = json.loads(task_path.read_text())
        data = raw.get("result", raw)
        task = {
            key: data.get(key)
            for key in (
                "task_id",
                "status",
                "created_at",
                "updated_at",
                "processing_seconds",
                "error",
            )
        }
        result = data.get("result") or {}
        task["context_count"] = result.get("context_count")
        task["queue_status"] = result.get("queue_status")
        task["tokens"] = ((result.get("telemetry") or {}).get("summary") or {}).get("tokens")
    initial, events = {}, []
    for number, line in enumerate(log.read_text(errors="replace").splitlines(), 1):
        row = parse_event(line, number)
        if row is None:
            continue
        if number <= start_line:
            if row["event"] != "ignored_limit":
                initial[row["role"]] = row
            continue
        events.append(row)
    reference = task.get("created_at") if task else None
    if reference is None and events:
        reference = datetime.fromisoformat(events[0]["timestamp_utc"]).timestamp()
    for row in events:
        row["elapsed_seconds"] = round(
            datetime.fromisoformat(row["timestamp_utc"]).timestamp() - reference, 3
        )
    summary = dict(Counter(row["event"] for row in events))
    causes = dict(
        Counter(row["rate_type"] or "unknown" for row in events if row["event"] == "decrease")
    )
    data = {
        "source_log": str(log),
        "start_line": start_line,
        "task": task,
        "elapsed_reference": "task_created_at"
        if task and task.get("created_at") is not None
        else "first_event",
        "initial_windows": initial,
        "summary": summary,
        "decrease_causes": causes,
        "events": events,
    }
    prefix.parent.mkdir(parents=True, exist_ok=True)
    prefix.with_suffix(".json").write_text(json.dumps(data, ensure_ascii=False, indent=2))
    with prefix.with_suffix(".csv").open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows(events)
    lines = [
        "# 真实 HTTP 模型窗口完整记录",
        "",
        f"日志：`{log}`。行号从 1 开始；本次事件从第 {start_line + 1} 行读取。",
        "",
    ]
    if task:
        elapsed = (
            (task["updated_at"] - task["created_at"])
            if task.get("updated_at") and task.get("created_at")
            else None
        )
        lines.extend(
            [
                f"Task：`{task['task_id']}`；状态：`{task['status']}`；Task 墙钟：{elapsed:.3f} 秒。",
                "",
            ]
            if elapsed is not None
            else []
        )
        lines.extend(
            [
                f"关联向量 Work 数：{task['context_count']}。",
                "",
                f"Token 统计：`{json.dumps(task['tokens'], ensure_ascii=False)}`。",
                "",
            ]
        )
    lines.extend(
        [
            f"事件计数：`{json.dumps(summary, ensure_ascii=False)}`。",
            "",
            f"有效缩窗原因：`{json.dumps(causes, ensure_ascii=False)}`。",
            "",
            "缩窗的 RPM/TPM 来自 provider 错误证据；没有证据时标 unknown。扩窗的原因是当前代成功信用，last_rate_type 关联最近一次有效限流。旧 epoch 的 429 单独记为 ignored_limit，窗口保持不变。",
            "",
            "初始窗口来自本轮之前最近的窗口记录；本轮中创建的模型窗口会出现在 initialize 事件中。相对时间以 Task 创建时间为基准；未提供 Task 时以首条窗口事件为基准。",
            "",
        ]
    )
    if initial:
        lines.extend(["| 模型 | Provider | 资源 | 本轮前窗口 | epoch |", "|---|---|---|---:|---:|"])
        for role, row in initial.items():
            lines.append(
                "| "
                + " | ".join(
                    cell(x)
                    for x in (
                        row["model_name"],
                        row["provider"],
                        role,
                        row["new_limit"],
                        row["epoch"],
                    )
                )
                + " |"
            )
        lines.append("")
    lines.extend(
        [
            "以下列出全部事件，不省略。完整机器字段同时保存在同名 CSV 和 JSON。",
            "",
            "| # | UTC 时间 | 北京时间 | 距基准秒 | 模型 / Provider | 资源 | 事件 | epoch / 请求 epoch | 窗口 | 原因 / 限流类型 | Provider code | 冷却秒 | 失败前重入队次数 | 成功信用 | 日志行 |",
            "|---:|---|---|---:|---|---|---|---|---|---|---|---:|---:|---:|---:|",
        ]
    )
    for number, row in enumerate(events, 1):
        if row["event"] == "increase":
            reason = f"成功信用；最近限流 {row['last_rate_type']}"
            code = row["last_provider_code"]
        else:
            reason = f"{row['reason'] or 'unknown'} / {row['rate_type'] or 'none'}"
            code = row["provider_code"]
        values = (
            number,
            row["timestamp_utc"],
            row["timestamp_cst"],
            row["elapsed_seconds"],
            f"{row['model_name']} / {row['provider']}",
            row["role"],
            row["event"],
            f"{row['epoch']} / {row['request_epoch']}",
            f"{row['old_limit']} → {row['new_limit']}",
            reason,
            code,
            row["cooldown_seconds"],
            row["requeue_count"],
            row["success_credit"],
            row["source_line"],
        )
        lines.append("| " + " | ".join(cell(value) for value in values) + " |")
    if not events:
        lines.extend(["", "本轮未观察到窗口事件；这不构成真实 429 恢复覆盖。"])
    prefix.with_suffix(".md").write_text("\n".join(lines) + "\n")
    print(
        json.dumps(
            {"output": str(prefix), "summary": summary, "causes": causes}, ensure_ascii=False
        )
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", type=Path)
    parser.add_argument("--start-line", type=int, default=0)
    parser.add_argument("--output-prefix", type=Path, required=True)
    parser.add_argument("--task", type=Path)
    args = parser.parse_args()
    export(args.log, args.start_line, args.output_prefix, args.task)


if __name__ == "__main__":
    main()
