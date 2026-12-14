---
'@openviking/react': patch
---

## en-US

Fix Console Terminal CLI argument parsing for leading boolean flags, combined short options, attached short values containing `=`, and command aliases (`list`, `del`, `delete`, `rename`).

## zh-CN

修复控制台内置 Terminal CLI 参数解析：支持布尔开关置于位置参数之前且不再误吞字面 `true`/`false`，支持合并短参数与含 `=` 的紧贴短参数值，并支持常用命令别名（`list`、`del`、`delete`、`rename`）。
