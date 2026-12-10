# 后台索引修复

后台修复在现有语义和 embedding 链路发生失败或显式降级时保存修复单，
随后对仍属于同一源实例的受支持阶段退避回补。本功能不扫描历史内容中的缺失索引。

## 配置落账和派发

默认开启故障落账和 embedding 自动修复；语义修复需单独开启：

```json
{
  "index_repair": {
    "record_failures": true,
    "enabled": true,
    "semantic_repair_enabled": false,
    "dispatch_interval_seconds": 5,
    "retry_base_seconds": 30,
    "retry_max_seconds": 3600,
    "lease_seconds": 120,
    "heartbeat_seconds": 30
  },
  "storage": {
    "repair_store": {
      "provider": "sqlite",
      "params": {}
    }
  }
}
```

SQLite 默认路径为 `<storage.workspace>/index_repair/repair.db`。
RepairStore 独立于 TaskStore。若要同时关闭落账和派发，
将 `record_failures` 和 `enabled` 都设为 `false`。

`enabled=true` 开启 embedding 回补；再设置 `semantic_repair_enabled=true`
才派发受支持的语义修复。每实例串行处理一张修复单，派发间隔不得低于 5 秒。
失败使用持久化、带抖动的指数退避，模型内部重试沿用现有 provider 配置。

多主机部署使用 `storage.repair_store.provider=postgres` 或 `mysql`，
并提供对应 SQL 连接参数。共享文件存储的实例必须共享修复数据库、service name
和路径锁协调配置。源引用覆盖同一数据库内的全部 service name，不覆盖独立数据库。
不要跨主机共享 SQLite 文件。

## 查看积压

`GET /api/v1/system/index-repair/summary` 沿用现有管理员接口鉴权，
要求 ADMIN 或 ROOT。返回落账/派发开关、各状态数量及最老时间，
范围限定为请求 account，不返回源正文、URI 或凭据。

状态包括 `pending`、`inflight`、`retry_wait`、`blocked` 和 `obsolete`。
源、契约、产物及必要下游验证通过后，按当前尝试身份条件删除成功项。
Task 完成或向量记录存在不能单独证明修复成功。

## 支持范围和恢复边界

资源文件 embedding、目录 L0/L1 embedding、资源文件语义及其必要父目录聚合、
目录聚合，在具备原始源租约、源身份和依赖证据时可以回补。
语义请求的 `vectorize=false` 会修复并验证 sidecar，不调用 embedding。

源协议目前要求 native localfs，且所有写入经过 RAGFS/VikingFS 协调。
安装本次改动需要重新构建 native binding。不支持的源后端，
或缺少原始 capability 的旧消息会落账为 blocked。
源替换，包括同 URI、同字节删除重建，会使旧修复单 obsolete。

手工摘要和 preset 摘要受到保护。FILE_ONLY system 内容、privacy 和内部源不参与修复。
memory 修复和 skill 语义修复暂时 blocked；skill embedding 尚未完成端到端验收。
模型、预处理、向量空间或集合契约变化会阻断旧尝试。
当前没有配置变化自动唤醒，也没有公开 retry/pause/resume API；
新的真实处理故障可以产生新的修复快照。

语义输出持久保存为 account 受保护 `_system/index_repair` 目录中的内容寻址 JSON，
SQL 仅保存引用和哈希。重试可复用已经验证的语义输出和已写向量；
若在模型输出持久化之前崩溃，可能需要重新调用模型。

成功清理会保留共享源 marker，并按 token 校验释放。
登记、checkpoint 发布或最终清理附近的崩溃可能留下孤儿 marker 或产物目录。
当前没有自动孤儿扫描，也不会按 TTL 删除共享 marker。
绕过源协议的外部写入、远端向量后端和线上延迟需要单独验收。
