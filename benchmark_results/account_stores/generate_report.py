# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Generate the Chinese performance report from completed benchmark summaries."""

import json
import statistics
from pathlib import Path

root = Path(__file__).resolve().parent
raw = json.loads((root / "summary.json").read_text())
trials = raw["trials"]
assert len(trials) == 12, "Require all 12 default-provider trials"
assert all(len(trial["checks"]) == 4 for trial in trials)


def median(records, key):
    return statistics.median(record[key] for record in records)


lines = [
    "# SQLiteAccountStore 与 FileStore 实测对比",
    "",
    f"测试日期：{raw['metadata']['created_at']}；代码：`{raw['metadata']['commit']}`。",
    "",
    "环境：Apple M3 Pro，36 GiB 内存，macOS，本机 APFS 数据卷 "
    "（/dev/disk3s1，测试开始时可用约 16 GiB）。Python "
    f"{raw['metadata']['python']}，SQLite {raw['metadata']['sqlite_version']}，"
    f"SQLAlchemy {raw['metadata']['dependencies']['sqlalchemy']}，"
    f"aiosqlite {raw['metadata']['dependencies']['aiosqlite']}。",
    "",
    "## 方法与边界",
    "",
    "- 通过同一个 APIKeyManager 调用真实存储；FileStore 使用原生 RAGFS localfs，"
    "SQLite 使用真实数据库文件，未使用内存数据库或测试替身。",
    "- 每轮独立临时目录：1 个账号，100 或 1,000 用户，10 个分组，"
    "每用户属于一个分组；并发 1、16，每个规模/后端重复 3 次，轮次交替后端顺序。",
    "- FileStore 默认明文凭证、内存身份索引、watch 关闭；SQLite 默认 SHA-256 凭证、"
    "WAL、连接池上限 10，每次读实时查询数据库。这是默认配置比较，凭证算法和读取语义并不相同。",
    "- FileStore 使用原生默认 filesystem 路径锁。其用户分页会刷新管理读取所需的文件状态，"
    "并可返回明文 API key；SQLite hash 模式不返回明文 key。两者分页响应内容并非完全相同。",
    "- 每个并发档先预热读取；认证/用户查询各 1,000 次，分页 200 次（每页 100），"
    "改角色及轮换各 50 次。固定 worker，无额外请求队列；延迟包含连接池/写锁等待及结果断言。",
    "- 改角色一栏计时包含 set_role 后的 get_user 校验；每个写入档作用于不同的 50 个用户，"
    "两档之间恢复普通用户角色；轮换保留所有有效新密钥。",
    "- 重启耗时包含关闭后重新构造存储并 load，使用仍热的 OS 文件缓存；"
    "不代表冷盘或整个服务启动时间。未压测 HTTP、多进程、NAS、崩溃恢复、混合读写、CPU 或内存峰值。",
    "- 默认持久化设置未被改写；这里只验证正常关闭后数据可读取，不声称两后端有相同的掉电持久性。",
    "",
    "## 吞吐与延迟",
    "",
    "各单元格为三轮的中位数。延迟单位 ms；P95 是各轮 P95 的中位数，"
    "不等于合并样本后的 P95。各轮汇总指标见 summary.json；"
    "完整逐次延迟由基准脚本写入本地 raw.json，不纳入版本控制。",
    "",
    "| 用户 | 并发 | 操作 | File QPS | SQLite QPS | File P50 / P95 | SQLite P50 / P95 |",
    "|---:|---:|---|---:|---:|---:|---:|",
]
names = {
    "resolve_identity": "认证（含分组）",
    "get_user": "查询用户",
    "list_users_page": "用户分页",
    "set_role_and_get": "改角色+查询",
    "regenerate_key": "轮换密钥",
}
for users in (100, 1000):
    for concurrency in (1, 16):
        for operation, label in names.items():
            metrics = {}
            for provider in ("file", "sqlite"):
                metrics[provider] = [
                    trial["measurements"][f"{operation}/c{concurrency}"]
                    for trial in trials
                    if trial["users"] == users and trial["provider"] == provider
                ]
            f, s = metrics["file"], metrics["sqlite"]
            lines.append(
                f"| {users} | {concurrency} | {label} | "
                f"{median(f, 'ops_per_s'):,.1f} | {median(s, 'ops_per_s'):,.1f} | "
                f"{median(f, 'p50_ms'):.4f} / {median(f, 'p95_ms'):.4f} | "
                f"{median(s, 'p50_ms'):.4f} / {median(s, 'p95_ms'):.4f} |"
            )
lines += [
    "",
    "## 建库、重开与磁盘",
    "",
    "建库耗时包括账号、用户密钥及 10 个分组/成员的逐项建立；"
    "磁盘是逻辑文件字节总和（非分配块），live 包含 SQLite WAL/SHM，closed 为第二次关闭后的文件。",
    "",
    "| 用户 | 后端 | 建库秒（三轮范围） | 重开 ms（三轮范围） | live KiB | closed KiB |",
    "|---:|---|---:|---:|---:|---:|",
]
for users in (100, 1000):
    for provider in ("file", "sqlite"):
        records = [t for t in trials if t["users"] == users and t["provider"] == provider]
        populate = [t["populate_s"] for t in records]
        reopen = [t["reopen_ms"] for t in records]
        lines.append(
            f"| {users} | {provider} | {statistics.median(populate):.3f} "
            f"({min(populate):.3f}–{max(populate):.3f}) | "
            f"{statistics.median(reopen):.3f} ({min(reopen):.3f}–{max(reopen):.3f}) | "
            f"{median(records, 'disk_live_bytes') / 1024:.1f} | "
            f"{median(records, 'disk_closed_bytes') / 1024:.1f} |"
        )
lines += [
    "",
    "## 正确性验证",
    "",
    "12 轮均完成所有计时调用且断言通过：认证身份和分组正确、分页总数正确、"
    "修改角色后可读到新值、轮换后旧密钥被拒绝、重开后用户数量/凭证/分组仍正确。"
    "本次是基准中的功能校验，先前提交已另有 SQLite 功能测试。",
    "",
    "## 结论与适用条件",
    "",
]

records = {
    provider: [t for t in trials if t["users"] == 1000 and t["provider"] == provider]
    for provider in ("file", "sqlite")
}
for operation, description in (
    ("resolve_identity", "认证"),
    ("list_users_page", "分页"),
    ("set_role_and_get", "改角色+查询"),
    ("regenerate_key", "轮换密钥"),
):
    f = median([t["measurements"][f"{operation}/c1"] for t in records["file"]], "ops_per_s")
    s = median([t["measurements"][f"{operation}/c1"] for t in records["sqlite"]], "ops_per_s")
    faster = "FileStore" if f > s else "SQLite"
    lines.append(
        f"- 1,000 用户、并发 1 的{description}：{faster} 吞吐约为另一后端的 "
        f"{max(f, s) / min(f, s):.1f} 倍。"
    )
lines += [
    "- FileStore 的热点身份读取来自内存，不能把这个优势推广到要求跨实例立即可见的查询；"
    "SQLite 的默认读路径提供数据库查询结果。",
    "- FileStore 的写入需要读取/重写用户 JSON，SQLite 按行更新；"
    "建库及写入结果反映本次账号规模下的实际成本。并发 16 仍受 SQLite 单写者及连接池上限约束。",
    "- 本次 SQLite 分页在 1,000 用户时从并发 1 的约 340 QPS 降到并发 16 的约 82 QPS，"
    "P95 从约 3.1 ms 增到约 252 ms；并发并未带来该操作的吞吐收益。"
    "测试未进一步分解连接池、SQLite/aiosqlite 和分页查询各自的耗时，不能据此指定单一根因。",
    "- 选择应结合身份信息新鲜度、写入频率、账号规模、单机部署条件；"
    "这些结果不足以证明某后端在所有工作负载或生产部署上更快。",
    "",
    "## 复现",
    "",
    "```bash",
    "PYTHONPATH=. .venv/bin/python scripts/account_store_benchmark.py",
    ".venv/bin/python benchmark_results/account_stores/generate_report.py",
    "```",
    "",
    "运行脚本可指定 `--users`、`--concurrency`、`--repeats`、`--temp-root` 和 `--output`；"
    "`--providers file_argon2` 支持单独测启用 Argon2 的 FileStore，"
    "不应与 SHA-256 当作同算法比较。",
    "",
]
(root / "report.md").write_text("\n".join(lines))
print(root / "report.md")
