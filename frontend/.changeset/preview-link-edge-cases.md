---
'@openviking/react': patch
---

## en-US

Resolve Markdown links in file previews without losing resource identity. Relative links decode their escapes so a directory stored as `Finance#Q4` opens from `Finance%23Q4/guide.md`, while absolute resource URIs keep `%2F`, `%23` and `%25` escaped. A cross-document fragment now belongs to one navigation: it is located only after the target layer is visible, and leaving the file or switching summary level discards it instead of replaying the old scroll. A home-alias link resolves its alias before the root check, so the first click inside a concrete user root succeeds.

## zh-CN

修复文件预览中的 Markdown 链接，避免丢失资源身份。相对链接的转义按作者原文解码，存储名为 `Finance#Q4` 的目录可以从 `Finance%23Q4/guide.md` 打开；绝对资源 URI 则保留 `%2F`、`%23`、`%25` 的转义。跨文档片段只属于一次导航：目标层可见后才定位，离开文件或切换摘要层级即丢弃，不再重放旧的滚动位置。home 别名链接先解析别名再做根目录校验，首次点击即可在具体 user 根内成功。
