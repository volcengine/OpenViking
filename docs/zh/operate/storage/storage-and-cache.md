---
description: 配置 V2 主备多写存储、RAGFS 查询缓存与分布式 PathLock（Redis/Dynamic/PostgreSQL），以及面向多实例竞争消费的 PostgreSQL QueueFS。
---

# 存储、缓存与队列

OpenViking 默认采用本地嵌入式存储与 SQLite QueueFS。当需要主备异步文件复制、查询结果缓存、分布式 PathLock 或多实例共享任务队列时，可按需启用以下能力。

---

## V2 主备多写存储

V2 多写以一个主后端作为唯一权威数据源，并在后台将文件变更异步复制到一个或多个备后端。

### 读写与一致性语义

- **所有读只走主后端：** 业务直接读取始终访问主后端，备后端不承接读流量。
- **主后端成功即返回：** 写入主后端成功即立即返回，不等待 metadata 持久化或备端完成复制应用。模型为最终一致——若进程在主后端写入成功与事件持久化之间崩溃，可能丢失该次复制事件，需要从主后端重建受影响的备后端。
- **分区元数据仅存于主后端：** 每个账号在首次创建时固定分配 `initial_partitions`（默认 `16`）个 metadata partition，已有账号不随配置修改而变更，当前不支持扩缩容。
- **观测方式：** V2 不提供同步状态或手工重试 API/CLI，请通过 Prometheus 多写指标监控队列深度、worker 失败、备端复制延迟（backup lag）与协议状态（见[监控与排障](../observability/monitoring.md)）。

### 配置示例

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "backups": {
        "initial_partitions": 16,
        "checkpoint_interval_secs": 86400,
        "reconcile_existing_data": false,
        "provider": "filesystem",
        "items": [
          {
            "name": "local-backup",
            "backend": "local",
            "params": {
              "workspace": "./data/backup"
            }
          }
        ]
      }
    }
  }
}
```

| 字段（`backups.*`） | 默认值 | 含义 |
| --- | --- | --- |
| `initial_partitions` | `16` | 账号初始化时创建的 metadata partition 数量 |
| `checkpoint_interval_secs` | `86400` | Checkpoint 扫描间隔（最小 `60`） |
| `reconcile_existing_data` | `false` | 首次启用时扫描主后端存量文件并写入 V2 metadata |
| `provider` | `"filesystem"` | 元数据段提供方（Metadata segment provider）：`filesystem` 或 `cache` |
| `instance` | `"default"` | `provider` 为 `cache` 时选择的顶层 `cache.instances.<name>` |

每个 `items[]` 需提供唯一 `name`（不得为 `"primary"`）、`backend`、对应 `params` 及可选的独立 `encryption`（见[加密与公网访问](../security/encryption-and-proxy.md)）。旧 V1 的 sync/ack/retry/exclude/redirect 字段会打印警告并忽略。

### 首次启用、变更备后端与回滚

- **首次启用：** `.multiwrite.json` 不存在时，启动会创建 `V2/migrating`、开启前台 V2 事件提交，若 `reconcile_existing_data: true` 则扫描存量主后端文件对账，完成后切至 `stable`（不会删除备后端上多余旧文件）。启用前及回滚二进制前必须先完成完整备份。
- **增删或更名备后端：** 当配置的备后端名称集合与持久化 `backend_states` 不一致时，启动会重置 V2 metadata 并全量扫描主后端现有文件。该操作会抬升存储 IOPS 且不保留历史删除/移动记录，务必在停写维护窗口内执行。

---

## RAGFS 查询缓存、CacheRuntime 与 PathLock

`CachedFileSystem` 是面向只读查询（`stat`、`read_dir`、`tree_directory`、`glob_directory`、`grep`）的可选加速层，底层文件系统仍是权威数据源。

> **CacheFS 单写者前提：** 同一缓存命名空间只允许单个 OpenViking/RAGFS 进程写入，且外部进程不得绕过 RAGFS 直接修改底层存储。启用分布式 PathLock 不会解除 CacheFS 的单写者限制。

### 共享 CacheRuntime 架构

```text
OpenViking -> RAGFS / MountableFS
  |-> CachedFileSystem --------\
  |-> QueueFS (backend="cache") +-> CacheRuntime -> RedisProvider（内置）
  `-> RedisPathLockProvider ---/                `-> DynamicProvider（C ABI .so）
  `-> Backend FileSystem
```

`CacheRuntime` 在顶层 `cache.instances` 中声明（必须包含 `default`），顶层 `service_name`（默认 `"openviking-server"`）作为 Redis key 命名空间；独立部署务必使用不同 `service_name`。

Valkey 可使用相同的内置 `redis` provider 和 `redis://` 或 `rediss://` endpoint。[issue #6425](https://github.com/volcengine/OpenViking/issues/6425) 报告的 RAGFS 缓存兼容性测试涵盖 Valkey 7.2.14、8.0.11、8.1.10、9.0.6 和 9.1.2。本地启动 Valkey 时，使用 `valkey-server` 替代 `redis-server`。

### 配置示例

```json
{
  "service_name": "openviking-server",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "standalone",
          "endpoints": ["redis://127.0.0.1:6379"],
          "pool_size": 32,
          "connect_timeout_ms": 10000,
          "command_timeout_ms": 5000,
          "default_ttl_seconds": 300
        }
      },
      "locks": {
        "provider": "redis",
        "params": {
          "endpoints": ["redis://127.0.0.1:6379"]
        }
      }
    }
  },
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "cachefs": {
        "backend": "cache",
        "instance": "default",
        "shared_redis_ttl_seconds": 0
      },
      "pathlock": {
        "provider": "cache",
        "instance": "locks",
        "lock_expire_secs": 30.0
      }
    }
  }
}
```

### 关键参数与不兼容迁移

- **Redis 参数（`cache.instances.<name>.params`）：** `mode`（`"standalone"`）、`endpoints`（明文 `redis://` 或 TLS `rediss://`）、`username`、`password_env`、`pool_size`（`32`）、`connect_timeout_ms`（`10000`）、`command_timeout_ms`（`5000`，**必须 `> 0`**，Server、RAGFS 与 Gateway 均已拒绝显式 `0`）、`default_ttl_seconds`（`300`，`0` 表示无 TTL）、`tls_insecure_skip_verify`（`false`）。所有 Redis 读命令统一发往主节点。
- **共享 Redis TTL（`storage.agfs.cachefs.shared_redis_ttl_seconds`）：** 当 CacheFS 与 QueueFS、cache PathLock 或 expiry 调度共用 Redis 时，可将其设为低于 `default_ttl_seconds` 以缩短缓存保留（Redis `maxmemory` 与淘汰策略仍作用于整个实例，硬隔离请使用独立 Redis）。
- **DynamicProvider（`provider: "dynamic"`）：** 通过 `params.library` 加载导出 `openviking_cache_provider_v1` 符号的外部 `.so`（C 契约见 `crates/ragfs/include/openviking_cache_provider_v1.h`，用于接入 YuanRong、Mooncake 等系统）。支持 CacheFS 与 QueueFS；cache PathLock 仅支持内置 `redis`。
- **PathLock（`storage.agfs.pathlock`）：** `provider` 支持 `"filesystem"`（默认）、`"memory"`、`"sqlite"`、`"postgres"`（配置 `postgres_dsn_env`，无需 Redis，见[服务端配置](../../reference/config/server.md)）或 `"cache"`（Redis）。Redis HASH 按 scope 拆分：`{service_name}:ov:pathlock:{global|scope:_system|scope:account:{account}}:tokens`。切勿混部旧单 HASH 版本与新 scope 版本，升级时须停写并等待至少 `2 * lock_expire_secs`。

| 已移除旧配置 | 标准替代配置 |
| --- | --- |
| `storage.agfs.cache` | 顶层 `cache.instances` + `storage.agfs.cachefs.backend: "cache"` |
| `storage.agfs.queuefs.backend: "redis"` 与 `queuefs.redis` | `storage.agfs.queuefs.backend: "cache"` + 顶层 `cache` |
| Redis `mode: "singleton"` | `mode: "standalone"` |
| `tls_enabled: true` | `rediss://` 地址 |
| `read_from_replica` / `command_timeout_ms: 0` | 已移除 / 拒绝；请配置正数 `command_timeout_ms` |

### 失效机制、请求合并与容错

查询结果按 `{<service_name>}:ov:cache:v1:<path_key>:<op>` 分桶并登记在 ZSET 索引 `{<service_name>}:ov:cacheidx:v1` 中，配合 `__epoch` 令牌与完整请求参数校验防止回写陈旧数据。写操作通过 Lua 原子执行 `UNLINK` + `ZREM` 并用 `ZSCAN` 清理后代桶；进程内并发 miss 通过 inflight 表合并。内部 PathLock 文件（`.path.ovlock`、`.exact.ovlock.*`）不进入缓存。任何缓存读写异常均回源底层存储，不影响正确性。

---

## VikingFS 正文缓存

`storage.agfs.content_cache` 是面向 `VikingFS.read_file` 完整文本正文的可选进程内 LRU+TTL 缓存。每次读取仍先执行 URI 解析和 ACL/namespace 校验，再查询缓存，因此不会缓存鉴权或账号结果；`with_meta=True` 与 `max_bytes` 读取始终绕过缓存。写入、删除、复制、移动、快照恢复、账号清理以及底层 AGFS 直写都会使受影响条目失效。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 为每个 `VikingFS` 实例启用文本正文缓存 |
| `ttl_seconds` | `600` | 缓存项存活时间（秒，有限正浮点数） |
| `max_entries` | `4096` | 每个实例最多缓存的条目数 |
| `max_entry_bytes` | `262144` | 单条正文可缓存的最大 UTF-8 字节数 |

> **仅限单进程 / 单写者：** 该缓存只存在于当前 Python 进程内，不会跨进程或跨副本同步。仅建议在单进程、单写者且没有绕开 OpenViking 的外部直写时开启；多副本部署或要求写入后立即全局一致时应保持关闭。

---

## PostgreSQL QueueFS

PostgreSQL QueueFS 将队列、消息和消费者租约持久化到 PostgreSQL，支持连接同一可写主库且共享 `service_name` 的多实例竞争消费。

### 初始化与配置

1. 由管理员或 migration 角色在目标库执行一次 v1 schema（运行时仅执行 DML，不建表不迁移）：
   ```bash
   psql "$OV_QUEUE_PG_DSN" -v ON_ERROR_STOP=1 \
     -f crates/ragfs/src/plugins/queuefs/postgres_schema.sql
   ```
2. 为专用运行账号授予最小 DML 权限：
   ```sql
   GRANT USAGE ON SCHEMA public TO queue_runtime;
   GRANT SELECT ON public.ov_queuefs_schema TO queue_runtime;
   GRANT SELECT, INSERT, UPDATE, DELETE
     ON public.ov_queuefs_queues, public.ov_queuefs_workers, public.ov_queuefs_messages
     TO queue_runtime;
   GRANT USAGE ON SEQUENCE public.ov_queuefs_messages_sequence_seq TO queue_runtime;
   ```
3. 在每个服务端/worker 环境导出 `OV_QUEUE_PG_DSN`，并在 `ov.conf` 中配置（竞争消费须设为 `mode: "shared"`；从 SQLite 切换不会自动迁移存量本地消息）：

```json
{
  "service_name": "production",
  "storage": {
    "agfs": {
      "queuefs": {
        "mode": "shared",
        "backend": "postgres",
        "postgres_dsn_env": "OV_QUEUE_PG_DSN",
        "postgres_lease_seconds": 60
      }
    }
  }
}
```

### 投递、租约与运维维护

- **持久化与领取：** `enqueue` 在 `synchronous_commit=on` 提交后返回（数据库需开启 `fsync`）。`dequeue` 通过队列级 advisory lock + `FOR UPDATE SKIP LOCKED` 领取，完整支持 `serial_key` 串行顺序与 `group_key` 单消费者归属。
- **至少一次投递与心跳：** 每个实例使用两条连接（建连与语句超时 5 秒，锁超时 1 秒），每 `floor(postgres_lease_seconds / 3)` 秒续约一次，支持超过租约时长的长任务。ACK 与 retry 均校验原领取实例的存活租约与归属；由于是至少一次投递，业务消费侧应按消息 ID 保证幂等。
- **故障恢复与清理：** 每次 `dequeue` 会自动回收所属节点缺失或租约已过期的处理中（`processing`）消息（不会影响存活节点正在执行的任务；租约过期的实例无法自动恢复，必须重启）。崩溃较多时可按需清理过期 worker 记录：
  ```sql
  DELETE FROM public.ov_queuefs_workers WHERE lease_expires_at <= clock_timestamp();
  ```
- **安全与验证：** `service_name`（1–256 UTF-8 字节）为协作实例间的逻辑命名空间（要求使用普通持久化表（logged table）且禁用 RLS）；如需互不信任租户间的强隔离，请使用独立的数据库与账号。可通过临时库脚本验证全部契约：`PG_BIN=/path/to/pg/bin python3 scripts/test_postgres_queuefs.py`。

## 相关文档

- [向量后端](vector-backends.md) 与 [备份与恢复](backup-and-restore.md)
- [自建服务部署](../deployment/self-hosted.md)
- [服务端配置参考](../../reference/config/server.md)
- [监控与排障](../observability/monitoring.md)
