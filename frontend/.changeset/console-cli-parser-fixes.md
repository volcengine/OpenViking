---
'@openviking/react': patch
---

## en-US

Align Terminal switches, combined short options and attached values with the ov CLI. Add `list`, `del`, `delete` and `rename` without overriding host commands. CommandConsole recognizes additional full prefixes through `inputAliases` while keeping the selected command intact on history recall. Omit disabled switches, quote multiword queries, scope `grep` with `-u` below the root, and use `write --content` or `--from-file` instead of positional content. Remove unsupported `session get --auto-create` and `find/search --telemetry`.

## zh-CN

终端的布尔开关、组合短选项和紧贴选项的值与 ov CLI 对齐。新增 `list`、`del`、`delete` 和 `rename` 别名，保留宿主同名命令。CommandConsole 可通过 `inputAliases` 识别额外的完整前缀，历史重放保留原命令。关闭开关时请省略该选项，含空格的查询词需整体加引号，`grep` 需用 `-u` 指定非根目录。写入内容请从位置参数迁移到 `write --content` 或 `--from-file`。移除 CLI 不支持的 `session get --auto-create` 和 `find/search --telemetry`。
