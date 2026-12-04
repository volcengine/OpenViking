---
'@openviking/react': patch
---

## en-US

URI popovers open on hover only; focus and restored focus leave them closed. When several source directories are selected, hover over the `+N` badge to see the list.

Match compact progress badges and prevent the selected-source button from covering the dropdown's bottom border.
Match the selector hover border.

Align Bot daily report and Wiki creation with the console flow: context-aware step titles, source summaries, and validated Skill suggestions. Keep recommended save locations on the card and open a directory picker for a custom location, with write checks before advancing. Keep additional instructions before scheduling and preserve answers when returning to a previous step. Match the console's shortcut spacing, tooltip appearance, Chinese descriptions and card spacing, and omit redundant source-picker help. Leave sources unselected when no directory is attached, and show removable tags for selected source paths.

Hide the built-in compile shortcuts while the Bot generates a reply.

Allow hosts to render the selected source directory with their own tag component.

In the custom save location picker, select a writable parent to create and select a subdirectory.

## zh-CN

路径气泡仅在鼠标悬停时显示，聚焦或弹窗关闭后的焦点恢复不会触发气泡。选择多个源目录后，悬停在 `+N` 上可查看列表。

序号使用控制台的紧凑样式，修复已选来源按钮遮住下拉框底边的问题。
选择框的 hover 边框对齐控制台。

同步 Bot 日报和 Wiki 创建流程：按入口显示步骤标题，精简来源目录展示，校验推荐 Skill。保存目录在卡片上展示推荐路径，点击自定义位置打开目录选择弹窗，继续前校验写入权限。补充要求先于定时配置，回退步骤时保留已选内容。快捷入口的间距、气泡样式、中文提示和配置卡片间距对齐控制台，来源选择器不重复展示接口说明。未提供源目录时默认留空，选中后展示可移除的路径标签。

Bot 生成回复时隐藏内置编译快捷入口。

宿主可以用自己的标签组件展示已选源目录。

自定义保存目录时，选中有写入权限的父目录后，可以新建并选择子目录。
