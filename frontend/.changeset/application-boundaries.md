---
'@openviking/react': minor
---

## en-US

Use `Console.onOpenUri` for command and conversation links. Remove `command.onOpenUri` and `conversation.onOpenUri`. The local `initI18n` call now returns void. Load remote translations separately.

## zh-CN

命令与对话统一通过 `Console.onOpenUri` 导航。删除 `command.onOpenUri` 和 `conversation.onOpenUri`。本地 `initI18n` 同步生效，返回 void，远端词条由应用另行加载。
