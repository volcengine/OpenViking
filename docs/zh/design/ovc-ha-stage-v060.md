# OVC v0.6.0：阶段性 HA／一致性修复

本阶段从云二期 c79ba99566be65f71eb6c524677eb8925538b8e5 出发，仅保留
退出排空和 ACL 并发一致性修复。base 内核保持原版；QA 与 KBS 不包含本轮改动。
这些是研发阶段修复，尚未完成原始最新 QA、硬崩溃恢复及正式物料准出。

## 保留范围

| 修复 | 原因和范围 | 验证与限制 |
|---|---|---|
| Worker 有界排空 | 停止后不再填并发槽，等待已领取任务；多队列共用退出预算 | 原默认 5 秒不变，部署可用 OPENVIKING_QUEUE_DRAIN_TIMEOUT_SECONDS 调整；不实现硬崩溃接续 |
| Bot 有界排空 | HTTP 关闭后给已受理任务有限完成窗口，再取消剩余任务 | 原默认立即取消不变，OPENVIKING_BOT_DRAIN_TIMEOUT_SECONDS 控制；SIGTERM 有证据，SIGKILL 原任务失败仍保留 |
| 目录索引提交租约 | 独立 semantic_refresh 提交与 SetACL 使用冲突租约，避免覆盖新 ACL | 复用官方 main #8919；content_write 的调用方租约不重复获取 |
| ACL 读一致性 | 已提交主键已有新权限，标量索引却仍返回旧权限 | 索引只发现显式记录 ID，权限字段经 get_strict；canonical ID 覆盖尚未进入索引的记录，错误不吞掉 |
| 继承与传输 | 初始记录和旧继承快照不能替代实时祖先权限；复制／移动保留目标 ACL 元数据 | 复用已有祖先规则及同一已提交记录；restricted 报告、传输字段保留合同均有回归 |

ACL 属于权限安全和一致性修复，而非仅在私有化环境添加新功能。
对照测试已经覆盖撤销权限、漏索引、显式 ID、后端错误、初始继承、父权限撤销、
向量传输及本地文件系统。多副本的配置生效窗口仍需单独验收；单元测试通过不等于
完整并发测试或交付通过。

## 最新 main 对照

2026-12-11 已拉取官方 main 52dc8cee48e04e7ad2911066533e849a77224430。

- f3c0d54902086a38d07e45b0aec04404026c65e4（#8919）已修目录提交与 ACL 更新串行化。
  本分支按云基线的队列入口适配该修复，没有整体 cherry-pick 主干或改用最新 main。
- 461a575ad6f46ebba264ffc94ddbed628333905b（#9004）进一步将向量准备移到锁外。
  它依赖较新的 guarded-upsert 接口及适配器改造，本阶段不为性能优化扩大移植范围。
- main 的 ACL 解析仍由标量索引取得权限字段；本阶段已提交记录读取不能由直接 pick
  #8919 替代。main 有合批优化，但不是相同的一致性修复。
- Worker 仍有原生 5 秒排空，Bot 关闭仍取消活动任务；main 的会话续接不等于同一原 Task
  硬崩溃自动恢复。

## 撤回与不修范围

已撤回 prepared_resource 空文件拒绝及永久 CompileTargetTag 错误终止；对应回归亦撤回。
空文件上传、永久错误无限重试、provider-specific args 等功能问题保留失败，标注为
“内核问题，本阶段跳过修复”，不通过修改 QA 期望或增加功能 workaround 获取通过。

没有新增 MySQL schema、Redis key、领取、重投或消息协议；没有修改 KBS。
OVC 平台 API 的私有化职责归 OVC Proxy，向量数据服务是另一个依赖边界。
本阶段不在内核增加 KBS 兼容入口，也不把未实现的 Proxy 适配写成已完成。

## 阶段验证

以下命令在云原镜像依赖下挂载阶段源码和原有测试运行：

```text
tests/storage/test_queue_manager.py
bot/tests/test_compile_shutdown.py
tests/storage/test_acl.py
tests/storage/test_acl_committed_records.py
tests/storage/test_viking_fs_acl_locking.py
tests/storage/test_viking_vector_scope_filter.py
tests/storage/test_vector_transfer.py
tests/storage/test_transfer_merge_binding.py
```

实际命令、结果、原始 QA 的失败及环境／物料差异以 deploy 仓库的
docs/OpenViking-v0.6.0-QA阶段测试报告.md 为准。阶段源码与现场 r7 调试镜像不同：
现场还含已撤回的功能修复，不能用它的 QA/P0 代表本阶段提交的验收。
