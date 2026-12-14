# 加密指南

本指南介绍如何在 OpenViking 中启用与运维静态数据加密和 API Key 哈希。密钥层级与密码学原理见 [数据加密](../concepts/10-encryption.md)。

## 概述

OpenViking 在 RAGFS 存储层使用按账号隔离的密钥透明加密新写入的文件，客户端无需改动现有 API、SDK 或 CLI 调用方式：

- **多租户隔离**：不同账号派生独立的数据加密密钥。
- **三种密钥提供方**：Local（`local`）、HashiCorp Vault（`vault`）、火山引擎 KMS（`volcengine_kms`）。
- **向后兼容**：启用加密不会改写已有明文文件；旧明文仍可正常读取，新写入内容自动加密。

**主备存储中的加密规则**（详见 [主备存储指南](./13-multi-write-storage.md)）：
- 全局 `encryption.enabled=true` 时，primary backend 必须加密。
- 每个 backup backend 通过自身的 `encryption.enabled` 独立控制是否加密。
- V2 多写元数据存储在 raw primary 上，不经过 `EncryptionWrappedFS`；OpenViking 不暴露也不需要公开加解密 API 来操作这些内部文件。

## 快速开始（Local 模式）

1. 初始化本地根密钥：

```bash
ov system crypto init-key --output-file ~/.openviking/master.key
chmod 600 ~/.openviking/master.key
```

2. 将 `encryption` 配置合并到 `~/.openviking/ov.conf`（保留已有模型与服务端配置）：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    }
  },
  "storage": {
    "workspace": "./data"
  }
}
```

3. 重启 `openviking-server`，通过 [Python SDK](../api/01-overview.md#完全不依赖配置文件使用-python-sdk-客户端)（或 `ov`）导入测试文件，再检查物理存储文件头：

```python
from pathlib import Path
from openviking_sdk import SyncHTTPClient

# 启用认证时，将 OPENVIKING_API_KEY 设为绑定租户身份的 user/admin key。
client = SyncHTTPClient(url="http://localhost:1933")
try:
    client.initialize()
    sample = Path("./encrypted-sample.txt")
    sample.write_text("Hello, encrypted world!", encoding="utf-8")
    imported = client.add_resource(path=str(sample), wait=True, timeout=120)
    results = client.find(query="encrypted", target_uri=imported["root_uri"])
    print(f"找到 {len(results.get('resources', []))} 个资源")
finally:
    client.close()
```

仅通过 API 检索成功并不能证明文件已静态加密——请按 [验证加密](#验证加密) 检查物理后端文件头是否以魔术数 `OVE1` 开头。

## API Key 哈希配置

文件加密与 API Key 哈希是两项独立控制：

| 加密层 | 配置项 | 算法 | 可逆性 | 用途 |
| --- | --- | --- | --- | --- |
| **文件层** | `encryption.enabled` | AES-GCM | 可逆 | 保护静态存储的整个文件 |
| **API Key 字段层** | `encryption.api_key_hashing.enabled` | Argon2id | 不可逆 | 不可逆地保护存储的 API Key 本身 |

默认 `encryption.api_key_hashing.enabled = false`：API Key 以明文保存在 JSON 文件中（启用 `encryption.enabled = true` 时整个文件受 AES-GCM 保护），`ov admin list-users --reveal-api-keys` 可显示完整密钥；若启用了文件加密但未启用哈希，服务端启动时会输出一条 INFO 提示日志。

启用 Argon2id 单向哈希以停止保存可还原的明文 API Key：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    },
    "api_key_hashing": {
      "enabled": true
    }
  }
}
```

启用后，无法从哈希值还原明文 Key，`ov admin list-users` 仅显示 `key_prefix`（调用方自身记录也无法显示明文），明文 Key 仅在创建用户或重新生成密钥时返回一次。

## 密钥提供方

| 提供方 | 适用场景 | 权衡要点 |
| --- | --- | --- |
| `local` | 开发环境、单节点部署 | 简单、无外部依赖；需自行管理本地文件权限与独立密钥备份 |
| `vault` | 生产环境、多云部署 | 企业级密钥管理与版本控制；需部署并维护 HashiCorp Vault |
| `volcengine_kms` | 火山引擎云环境 | 云原生密钥管理服务；绑定火山引擎环境 |

### Local 模式（`local`）

使用 `ov system crypto init-key --output-file ~/.openviking/master.key`（简写 `-f`）生成密钥文件。建议权限设为 `600`，定期独立备份，严禁提交到版本控制。

对于受控部署，也可在 `ov.conf` 中直接内联同一个 32 字节根密钥的 64 位十六进制字符串（可用 `openssl rand -hex 32` 生成，或复用已有 `master.key` 内容）：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "root_key": "<64 个十六进制字符的根密钥>"
    }
  }
}
```

- 不要同时配置 `root_key` 和 `key_file`；两者均省略时默认使用 `~/.openviking/master.key`。
- 内联密钥不会自动生成；丢失或更改后，已有密文将无法读取。
- 必须把 `ov.conf` 当作密钥文件保护（仅服务用户可读、安全备份、不入版本库）；生产环境建议使用 Vault 或 KMS。

### HashiCorp Vault 模式（`vault`）

**前置条件：** 已部署 Vault 服务，在服务端 Python 环境中安装 `hvac`，启用 Transit 与 KV 引擎，并准备满足下方策略的 Vault Token。

1. 启用 Transit 引擎、**择一**启用 KV 版本（推荐 v2），并由管理员预先创建 Transit 密钥：

```bash
vault secrets enable transit
vault secrets enable -path=secret -version=2 kv   # KV v1 使用 -version=1
vault write -f transit/keys/openviking-root-key type=aes256-gcm96
```

2. 配置 `ov.conf`：

```json
{
  "encryption": {
    "enabled": true,
    "provider": "vault",
    "vault": {
      "address": "https://vault.example.com:8200",
      "token": "hvs.xxxxxxxxxxxxxxxxxxxxx",
      "mount_point": "transit",
      "kv_mount_point": "secret",
      "kv_version": 2,
      "root_key_name": "openviking-root-key",
      "encrypted_root_key_key": "openviking-encrypted-root-key"
    }
  }
}
```

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `address` / `token` | 必填 | Vault 服务地址与认证令牌 |
| `mount_point` / `kv_mount_point` | `"transit"` / `"secret"` | Transit 与 KV 引擎挂载路径 |
| `kv_version` | `1` | KV 引擎版本（`1` 或 `2`） |
| `root_key_name` | `"openviking-root-key"` | Transit 引擎中的密钥名称 |
| `encrypted_root_key_key` | `"openviking-encrypted-root-key"` | KV 中保存封装根密钥的路径 |

3. 推荐的最小 Vault HCL 策略（KV v1 需将 `secret/data/...` 改为 `secret/...`；provider 启动时会探测 `sys/mounts`，权限不足仅记录告警，在 Transit 已启用时不阻断启动）：

```hcl
path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "transit/keys/openviking-root-key" {
  capabilities = ["read"]
}

path "secret/data/openviking-encrypted-root-key" {
  capabilities = ["read", "create", "update"]
}

path "transit/encrypt/openviking-root-key" {
  capabilities = ["update"]
}

path "transit/decrypt/openviking-root-key" {
  capabilities = ["update"]
}
```

### 火山引擎 KMS 模式（`volcengine_kms`）

**前置条件：** 已开通火山引擎 KMS 服务，在 [火山引擎 KMS 控制台](https://console.volcengine.com/kms) 创建 `AES_256` 对称密钥，并准备好 Access Key 与 Secret Key。

```json
{
  "encryption": {
    "enabled": true,
    "provider": "volcengine_kms",
    "volcengine_kms": {
      "key_id": "d926aa0d-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
      "region": "cn-beijing",
      "access_key": "AKLTxxxxxxxxxxxxxxxxxx",
      "secret_key": "Tmpxxxxxxxxxxxxxxxxxxxxxx",
      "endpoint": null,
      "key_file": "~/.openviking/openviking-volcengine-root-key.enc"
    }
  }
}
```

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `key_id` / `region` | 必填 | KMS 密钥 ID 与区域 |
| `access_key` / `secret_key` | 必填 | 火山引擎访问凭据 |
| `endpoint` | `null` | 可选自定义 KMS 端点 |
| `key_file` | `"~/.openviking/openviking-volcengine-root-key.enc"` | 封装根密钥本地缓存路径 |

推荐的最小 IAM 策略：

```json
{
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["kms:Encrypt", "kms:Decrypt"],
      "Resource": ["trn:kms:*:*:key/d926aa0d-xxxx-xxxx-xxxx-xxxxxxxxxxxx"]
    }
  ]
}
```

## 验证加密

1. **检查物理存储文件头**（API 返回的内容已解密）。加密文件以魔术数 `OVE1`（`4f 56 45 31`）开头：

```bash
hexdump -C ./data/agfs/your-file | head -1
# 加密文件:   00000000  4f 56 45 31 01 01 00 00  00 20 8a 7b 2c 9d 1e  |OVE1..... .{,..|
# 明文文件:   00000000  7b 22 63 6f 6e 74 65 6e  74 73 22 3a 5b 7b 22 70  |{"contents":[{"p|
```

2. **重启后读回验证**：重启 `openviking-server` 前后通过 API 读取同一份已导入文件，核对明文一致并确认物理文件头为 `OVE1`。不要把内部提供方调用抛出的任意异常当作加密生效证明（参数、依赖或网络错误均可能在解密前失败）。

## 迁移与切换密钥提供方

原地开启加密或切换 `encryption.provider` **不会重新加密已有文件**。如需加密已有公开 scope 或更换密钥提供方，应通过 [OVPack](09-ovpack.md#全量备份和恢复) 逻辑迁移到**全新的空**加密环境：

1. 停止业务写入，在原环境（保持旧提供方与密钥可用）运行时导出备份：

```bash
ov backup ./backups/before-encryption.ovpack
```

2. 停止 OpenViking，配置加密（或新密钥提供方）并指向**全新的空** workspace/backend。验证完成前保留原数据与加密密钥备份。
3. 启动新加密环境。`api_key` 模式下先创建目标账号及持 Admin Key 的恢复操作用户，再用该 Key 连接目标。由于创建账号会生成初始 scope 目录（`fail` 策略会拒绝恢复），**务必先确认目标仅包含新建账号的预置空目录**再执行 `--on-conflict overwrite`（若已有业务数据，请先停止并按 OVPack 指南备份目标与审查冲突）：

```bash
ov restore ./backups/before-encryption.ovpack --on-conflict overwrite
```

4. 切流前核对资源、用户、会话、访问权限与重建后的索引。OVPack 不包含 queue、upload、lock、watch 和 relation 文件等运行时/内部状态，需单独重建或验证。

## 故障排查

| 现象 | 排查与处理 |
| --- | --- |
| `Key file not found: ~/.openviking/master.key` | 检查路径是否正确、改用绝对路径，并确认 `~` 已正确展开 |
| `Failed to connect to Vault` | 检查 Vault 服务状态、`address` 配置、网络/防火墙连通性及 Token 是否有效未过期 |
| `Invalid credentials`（火山引擎 KMS） | 检查 `access_key`、`secret_key`、IAM 的 `kms:Encrypt`/`kms:Decrypt` 权限与 `region` |
| 已有密文无法读取 | 核对原根密钥、提供方配置、账号身份和密文完整性。Vault 需同时保留 Transit 密钥与存放封装根密钥的 KV 条目；KMS 需同时保留 KMS 密钥与本地封装密钥文件。**切勿通过生成新根密钥来修复旧密文读取。** |
| 部分读取返回密文 | 部分读取会先加载并校验整个加密文件再切片返回明文。请记录服务端版本，在测试副本上对比完整读取与部分读取，核对存储加密配置与相关修复后再升级，并保留原数据和密钥以便回退 |

## 相关文档

- [数据加密](../concepts/10-encryption.md) — 密钥层级与加密架构说明
- [服务端配置](../configuration/01-server.md) — `ov.conf` 完整配置参考
- [多租户](../concepts/11-multi-tenant.md) — 账号、用户与 Agent 隔离模型
- [主备存储指南](./13-multi-write-storage.md) — 主备后端加密规则
- [OVPack 导入与导出](09-ovpack.md#全量备份和恢复) — 迁移所需的逻辑备份与恢复
- Vault 外部参考：[KV v2](https://developer.hashicorp.com/vault/docs/secrets/kv/kv-v2)、[Transit API](https://developer.hashicorp.com/vault/api-docs/secret/transit)
