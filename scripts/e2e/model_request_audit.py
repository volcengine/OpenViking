#!/usr/bin/env python3
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Export actual per-request VLM tokens and estimate rolling minute load."""

import argparse
import csv
import json
import math
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path


def rolling_peak(rows, field, timestamp):
    ordered = sorted(rows, key=lambda row: row[timestamp])
    total = 0
    left = 0
    peak = 0
    for right, row in enumerate(ordered):
        total += row.get(field) or 0
        while left <= right and row[timestamp] - ordered[left][timestamp] >= 60:
            total -= ordered[left].get(field) or 0
            left += 1
        peak = max(peak, total)
    return peak


def export(log, prefix, rpm, tpm):
    rows = []
    for number, line in enumerate(log.read_text(errors="replace").splitlines(), 1):
        match = re.search(r'\bmessage=("(?:\\.|[^"\\])*")', line)
        if not match:
            continue
        message = json.loads(match[1])
        if not message.startswith("model_request {"):
            continue
        row = json.loads(message.removeprefix("model_request "))
        row["source_line"] = number
        row["count"] = 1
        row["start_cst"] = datetime.fromtimestamp(
            row["started_at_unix"], timezone(timedelta(hours=8))
        ).isoformat(timespec="milliseconds")
        row["end_cst"] = datetime.fromtimestamp(
            row["ended_at_unix"], timezone(timedelta(hours=8))
        ).isoformat(timespec="milliseconds")
        rows.append(row)
    known = [row for row in rows if row.get("total_tokens") is not None]
    tokens = sorted(row["total_tokens"] for row in known)
    durations = [row["duration_seconds"] for row in known]
    mean_tokens = sum(tokens) / len(tokens) if tokens else None
    mean_duration = sum(durations) / len(durations) if durations else None
    p95 = tokens[math.ceil(len(tokens) * 0.95) - 1] if tokens else None
    summary = {
        "requests": len(rows),
        "usage_known": len(known),
        "usage_unknown": len(rows) - len(known),
        "total_tokens": sum(tokens),
        "mean_tokens": mean_tokens,
        "p95_tokens": p95,
        "max_tokens": max(tokens) if tokens else None,
        "mean_duration_seconds": mean_duration,
        "rolling_start_token_peak": rolling_peak(rows, "total_tokens", "started_at_unix"),
        "rolling_end_token_peak": rolling_peak(rows, "total_tokens", "ended_at_unix"),
        "rolling_start_request_peak": rolling_peak(rows, "count", "started_at_unix"),
        "rpm_limit": rpm,
        "tpm_limit": tpm,
        "mean_based_parallelism_bound": min(rpm / 60, tpm / 60 / mean_tokens) * mean_duration
        if mean_tokens
        else None,
    }
    prefix.parent.mkdir(parents=True, exist_ok=True)
    prefix.with_suffix(".json").write_text(
        json.dumps({"summary": summary, "requests": rows}, ensure_ascii=False, indent=2)
    )
    if rows:
        with prefix.with_suffix(".csv").open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)
    lines = [
        "# 每次 VLM 请求的 Token 与窗口",
        "",
        f"配置参考：RPM={rpm}，TPM={tpm}。",
        "",
        "实际 Token 来自 provider 返回 usage。失败请求没有 usage 时保持未知，不填 0。请求开始时间由结束时间减 provider duration 估算；两种 60 秒 Token 峰值都是本进程的估算，不等于服务端精确限流账本。",
        "",
        f"汇总：`{json.dumps(summary, ensure_ascii=False)}`。",
        "",
        "平均预算并行度仅适用于均匀请求、持续满载和当前平均耗时；它不能证明最后一个窗口值已收敛。",
        "",
        "| # | 开始时间（北京，估算） | 结束时间（北京） | Job/尝试 | 窗口/epoch | 输入 | 输出 | 总 Token | 缓存输入 | max_tokens 参数 | 状态 | 限流类型 | 日志行 |",
        "|---:|---|---|---|---|---:|---:|---:|---:|---|---|---|---:|",
    ]
    for number, row in enumerate(rows, 1):
        values = [
            number,
            row["start_cst"],
            row["end_cst"],
            f"{row['job']}/{row['attempt']}/{row['physical_sequence']}",
            f"{row['window']}/{row['epoch']}",
            row["input_tokens"],
            row["output_tokens"],
            row["total_tokens"],
            row["cached_input_tokens"],
            row["max_tokens"],
            row["error_code"],
            row["rate_type"],
            row["source_line"],
        ]
        lines.append(
            "| "
            + " | ".join(
                "未知" if value is None else str(value).replace("|", "\\|") for value in values
            )
            + " |"
        )
    prefix.with_suffix(".md").write_text("\n".join(lines) + "\n")
    print(json.dumps(summary, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", type=Path)
    parser.add_argument("--output-prefix", type=Path, required=True)
    parser.add_argument("--rpm", type=int, required=True)
    parser.add_argument("--tpm", type=int, required=True)
    args = parser.parse_args()
    export(args.log, args.output_prefix, args.rpm, args.tpm)


if __name__ == "__main__":
    main()
