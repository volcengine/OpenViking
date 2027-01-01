# 迁移指南：从通用命令切换到 `ov skills`

`ov add-skill` 与 `ov skills add` 是同一命令，接受相同的选项，因此原有脚本可以继续使用。

## 通用命令与 `ov skills` 对照

| 场景 | 通用命令 | `ov skills` 命令 |
|---|---|---|
| 从 GitHub tree 安装 | 执行 `git clone <repo>`，再手动上传 | `ov skills add https://github.com/anthropics/skills/tree/main/skills/algorithmic-art` |
| 列举已安装技能 | `ov ls viking://~/skills` | `ov skills list` |
| 搜索技能 | 用通用的 `ov find` 搜索所有上下文 | `ov skills find "video generation"` |
| 查看技能内容 | `ov read viking://~/skills/video-generate/SKILL.md` | `ov skills show video-generate` |
| 查看附件 | `ov tree viking://~/skills/video-generate` | `ov skills show video-generate --files` |
| 更新技能 | 手动重新上传 | `ov skills update video-generate` |
| 删除技能 | `ov rm viking://~/skills/video-generate --recursive` | `ov skills remove video-generate` |
| 校验技能格式 | 无专用命令 | `ov skills validate ./skills/my-skill` |

## 主要区别

1. **统一命名空间**：`ov skills` 操作的是个人技能根目录 `viking://~/skills` 和账号共享技能根目录 `viking://agent/skills`，而非通用资源树。`list` 和 `find` 覆盖两个根目录；`-p` 可以限定在一个根目录内操作。
2. **来源跟踪**：通过 `ov skills add` 安装的技能会在 `.source.json` 中记录来源；从 Git 安装的技能可以用 `ov skills update` 刷新。
3. **分层查看**：`ov skills show` 支持 `-L 0/1/2`，分别查看摘要、概览或完整内容。
4. **支持 GitHub tree**：可以从 `https://github.com/.../tree/...` URL 直接安装，无须手动克隆。
5. **清理范围**：`ov skills remove` 还会删除技能的隐私配置，而 `ov rm` 只会删除技能目录。
