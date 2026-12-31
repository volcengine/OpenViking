# 常用资源管理命令示例

## 添加资源

```bash
# 本地文件
ov add-resource ./docs/api.md

# 按过滤条件导入本地目录
ov add-resource ./project --include "*.py,*.md" --ignore-dirs "node_modules"

# 从 URL 导入
ov add-resource https://example.com/guide.md

# 导入 Git 仓库并定时刷新
ov add-resource https://github.com/volcengine/OpenViking \
  --to "viking://resources/repos/OpenViking" \
  --watch-interval 60

# 导入到指定位置并等待处理完成
ov add-resource ./docs --to "viking://resources/docs/" --wait

# 自动创建父目录
ov add-resource ./guide.md -p "viking://resources/docs/{calendar:today}"
```

## 浏览资源

```bash
# 列出顶层资源
ov ls viking://resources/

# 递归列出目录内容
ov ls viking://resources/my-project/ --recursive

# 按限定深度查看目录树
ov tree viking://resources/my-project/ --level-limit 3

# 只列出路径
ov ls viking://resources/ --simple

# 查看文件状态
ov stat viking://resources/docs/api.md
```

## 读取内容

```bash
# 读取全文
ov read viking://resources/docs/api.md

# 指定读取的行范围
ov read viking://resources/docs/api.md --offset 10 --limit 20

# 读取目录摘要
ov abstract viking://resources/docs/

# 读取目录概览
ov overview viking://resources/docs/
```

## 写入内容

```bash
# 替换已有文件
ov write viking://resources/docs/api.md \
  --content "# Updated\n\nNew content." \
  --wait

# 创建新文件
ov write viking://resources/docs/new.md \
  --content "# New doc" \
  --mode create

# 向已有文件追加内容
ov write viking://resources/docs/notes.md \
  --content "\nNew line." \
  --mode append
```

## 管理目录

```bash
# 创建目录
ov mkdir viking://resources/new-project/

# 创建目录并添加说明
ov mkdir viking://resources/new-project/ --description "Project docs"

# 移动目录
ov mv viking://resources/old-name/ viking://resources/new-name/

# 删除文件
ov rm viking://resources/docs/old.md

# 递归删除目录
ov rm viking://resources/old-project/ --recursive
```

## 按内容或路径搜索资源

```bash
# 搜索文件内容
ov grep "TODO" --uri viking://resources/ --ignore-case

# 按 glob 模式查找文件
ov glob "**/*.md" --uri viking://resources/
ov glob "**/*.py" --uri viking://resources/
```

## 管理监视任务

```bash
# 列出启用的任务
ov task watch ls --active-only

# 查看任务详情
ov task watch show viking://resources/guide.md

# 暂停或恢复
ov task watch pause viking://resources/guide.md
ov task watch resume viking://resources/guide.md

# 调整刷新间隔
ov task watch update viking://resources/guide.md --interval 30

# 立即触发刷新
ov task watch trigger viking://resources/guide.md

# 移除监视任务
ov task watch rm viking://resources/guide.md

# 通过 add-resource 取消监视
ov add-resource https://example.com/guide.md \
  --to "viking://resources/guide.md" \
  --watch-interval 0
```

## OVPack 操作

```bash
# 导出
ov export viking://resources/my-project/ ./backups/my-project.ovpack

# 导入
ov import ./backups/my-project.ovpack viking://resources/imported/

# 备份所有公共作用域
ov backup ./backups/openviking.ovpack

# 从备份恢复
ov restore ./backups/openviking.ovpack --on-conflict overwrite
```

## 按语义搜索资源

```bash
# 在全部上下文中按语义查找
ov find "how to handle API rate limits"

# 在指定范围内查找
ov find "authentication flow" --uri "viking://resources/my-project"

# 按时间过滤
ov find "invoice" --after 7d --time-field created_at

# 只查找 L0 摘要
ov find "overview" --level 0

# 结合会话上下文搜索
ov search "best practices" --session-id abc123

# 通过意图分析搜索
ov search "how to implement OAuth 2.0"

# 组合使用：先搜索，再读取概览和全文
ov find "authentication" --uri "viking://resources/project-A"
ov overview viking://resources/project-A/backend
ov read viking://resources/project-A/backend/auth.md
```
