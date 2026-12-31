---
name: ov-server-operate
description: 用于部署和维护 OpenViking 服务，包括配置、安装、启动、停止服务和清理数据。需要搭建或管理 OpenViking 服务时使用。
compatibility: OpenViking CLI 已通过 `~/.openviking/ovcli.conf` 完成配置
---

# OpenViking 服务运维

本指南介绍生产环境中部署、管理和维护 OpenViking 服务的标准操作流程。

## 目录
- 服务配置
- 使用 uv 配置运行环境
- 使用 nohup 启动服务
- 停止服务
- 清理数据
- 验证与故障排查

## 服务配置

### 默认路径与目录结构

OpenViking 在 `~/.openviking/` 下使用如下标准目录结构：

```
~/.openviking/
├── ov.conf             # 服务端配置（必需）
├── ovcli.conf          # CLI 客户端配置
├── ov-venv/            # 由 uv 创建的虚拟环境
├── log/                # 服务日志目录
│   ├── openviking-server.log   # 服务进程的标准输出日志
│   └── openviking.log          # 服务日志
└── data/               # 工作区数据（在 ov.conf 中配置）
    ├── ...
    └── ...
```

### 配置文件

#### 1. 服务端配置（`~/.openviking/ov.conf`）

创建配置文件，至少包含以下配置。
- 将模型的 `api_key` 占位符替换为实际使用的 API Key。如果没有，请用户按火山引擎方舟平台的指南获取。
- 请用户自行设置 `root_api_key`，替换示例中的占位符。CLI 连接服务端时使用此密钥进行身份验证。

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "root_api_key": "your-root-api-key"
  },
  "storage": {
    "workspace": "~/.openviking/data/"
  },
  "parsers": {
    "code": {
      "gitlab_domains": ["code.byted.org"],
      "azure_devops_domains": ["ssh.dev.azure.com", "vs-ssh.visualstudio.com"]
    }
  },
  "embedding": {
    "dense": {
        "model": "doubao-embedding-vision-251215",
        "api_key": "your-volcengine-api-key",
        "api_base": "https://ark.cn-beijing.volces.com/api/v3",
        "dimension": 1024,
        "input": "multimodal",
        "provider": "volcengine"
    }
  },
  "vlm": {
    "model": "doubao-seed-1-8-251228",
    "api_key": "your-volcengine-api-key",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "temperature": 0.0,
    "max_retries": 2,
    "provider": "volcengine",
    "thinking": false
  },
  "log": {
    "level": "INFO",
    "output": "file",
    "rotation": true,
    "rotation_days": 3,
    "rotation_interval": "midnight"
  }
}
```

#### 2. CLI 配置（`~/.openviking/ovcli.conf`）

客户端从本机连接时使用以下配置：

```json
{
  "url": "http://localhost:1933",
  "api_key": "your-root-api-key"
}
```

远程连接时，将 `url` 设为远程服务地址（例如服务器的弹性公网 IP）。

## 使用 uv 配置运行环境

### 第一步：安装 uv（如果尚未安装）

```bash
# macOS/Linux
curl -LsSf https://astral.sh/uv/install.sh | sh

# 验证安装是否成功
uv --version
```

### 第二步：创建虚拟环境

在 `~/.openviking/ov-venv` 下创建独立的虚拟环境：

```bash
# 使用 Python 3.10 或更高版本创建虚拟环境
cd ~/.openviking
uv venv --python 3.12 ov-venv
```

### 第三步：激活虚拟环境并安装 OpenViking

```bash
# 激活虚拟环境
source ~/.openviking/ov-venv/bin/activate

# 安装或升级至最新版 openviking
uv pip install --upgrade openviking --force-reinstall

# 验证安装是否成功
which openviking-server
openviking-server --version
openviking-server --help
```

### 第四步：创建日志目录

```bash
mkdir -p ~/.openviking/log
```

## 使用 nohup 启动服务

### 标准启动流程

```bash
# 1. 激活虚拟环境
source ~/.openviking/ov-venv/bin/activate

# 2. 确保日志目录存在
mkdir -p ~/.openviking/log

# 3. 使用 nohup 启动服务
nohup openviking-server \
    > ~/.openviking/log/openviking-server.log 2>&1 &

# 4. 保存进程 ID，供后续操作使用
echo $! > ~/.openviking/server.pid

# 5. 10 秒后检查启动状态
sleep 10
curl -s http://localhost:1933/health
```

### 确认服务正在运行

```bash
# 方法一：检查健康端点
curl http://localhost:1933/health
# 预期结果：{"status": "ok"}

# 方法二：检查就绪状态（包括存储检查）
curl http://localhost:1933/ready

# 方法三：检查进程
ps aux | grep openviking-server | grep -v grep

# 方法四：检查日志输出
tail -10 ~/.openviking/log/openviking-server.log
tail -50 ~/.openviking/log/openviking.log
```

## 停止服务

### 正常停机流程

```bash
# 1. 找到服务进程
ps aux | grep openviking-server | grep -v grep

# 2. 发送 SIGTERM 信号，请求正常退出
# 方式 A：使用已保存的 PID
if [ -f ~/.openviking/server.pid ]; then
    kill $(cat ~/.openviking/server.pid)
    rm ~/.openviking/server.pid
fi

# 方式 B：按进程命令行匹配
pkill -f openviking-server

# 3. 等待进程停止
sleep 3

# 4. 确认服务已停止
ps aux | grep openviking-server | grep -v grep || echo "Server stopped successfully"

# 5. 如果仍在运行，强制终止进程
if pgrep -f openviking-server > /dev/null; then
    echo "Force killing server..."
    pkill -9 -f openviking-server
fi
```

## 清理数据

### 适用场景

以下情况可考虑执行全量数据清理：
1. 升级后的版本不兼容旧数据格式
2. 数据损坏或不一致
3. 需要重置为全新状态
4. 需要回收存储空间

### 标准清理流程

**重要：删除数据前务必先备份。**

```bash
# ==========================================
# 第一步：先停止服务
# ==========================================
echo "Step 1: Stopping OpenViking Server..."
if pgrep -f openviking-server > /dev/null; then
    pkill -f openviking-server
    sleep 3
    if pgrep -f openviking-server > /dev/null; then
        pkill -9 -f openviking-server
        sleep 1
    fi
fi

# 确认服务已停止
if pgrep -f openviking-server > /dev/null; then
    echo "ERROR: Server still running! Cannot proceed."
    exit 1
fi
echo "✓ Server stopped"

# ==========================================
# 第二步：创建备份（必需）
# ==========================================
echo ""
echo "Step 2: Creating backup..."
BACKUP_DATE=$(date +%Y%m%d_%H%M%S)
BACKUP_DIR=~/.openviking/backup_${BACKUP_DATE}

mkdir -p ${BACKUP_DIR}

# 备份配置文件
cp ~/.openviking/ov.conf ${BACKUP_DIR}/ 2>/dev/null || true
cp ~/.openviking/ovcli.conf ${BACKUP_DIR}/ 2>/dev/null || true

# 如果工作区存在，则备份工作区
WORKSPACE=$(python3 -c '
import json
import os
config_path = os.path.expanduser("~/.openviking/ov.conf")
if os.path.exists(config_path):
    with open(config_path) as f:
        cfg = json.load(f)
        ws = cfg.get("storage", {}).get("workspace", "./data")
        print(os.path.expanduser(ws))
' 2>/dev/null || echo "~/.openviking/data")

if [ -d "${WORKSPACE}" ]; then
    echo "Backing up workspace: ${WORKSPACE}"
    tar -czf ${BACKUP_DIR}/workspace_backup.tar.gz -C $(dirname ${WORKSPACE}) $(basename ${WORKSPACE})
fi

# 备份日志
if [ -d ~/.openviking/log ]; then
    cp -r ~/.openviking/log ${BACKUP_DIR}/ 2>/dev/null || true
fi

echo "✓ Backup created at: ${BACKUP_DIR}"
ls -lh ${BACKUP_DIR}/

# ==========================================
# 第三步：确认删除
# ==========================================
echo ""
echo "=========================================="
echo "WARNING: ABOUT TO DELETE ALL DATA!"
echo "=========================================="
echo "Workspace to delete: ${WORKSPACE}"
echo "Backup location: ${BACKUP_DIR}"
echo ""
read -p "Type 'DELETE' to confirm data removal: " CONFIRM

if [ "${CONFIRM}" != "DELETE" ]; then
    echo "Cleanup cancelled. Backup preserved at ${BACKUP_DIR}"
    exit 0
fi

# ==========================================
# 第四步：删除数据
# ==========================================
echo ""
echo "Step 4: Deleting data..."

# 删除工作区
if [ -d "${WORKSPACE}" ]; then
    echo "Deleting workspace: ${WORKSPACE}"
    rm -rf "${WORKSPACE}"
fi

# 可选：如需删除旧日志，请取消以下两行的注释
# echo "Deleting old log..."
# rm -rf ~/.openviking/log/*

# 清理临时文件
rm -f ~/.openviking/server.pid

echo "✓ Data deleted successfully"

# ==========================================
# 第五步：完成清理
# ==========================================
echo ""
echo "=========================================="
echo "Cleanup Complete!"
echo "=========================================="
echo "Backup preserved at: ${BACKUP_DIR}"
echo ""
echo "Next steps:"
echo "1. Reconfigure ov.conf if needed"
echo "2. Start the server: openviking-server"
echo "3. Verify with: curl http://localhost:1933/health"
echo ""
echo "To restore from backup:"
echo "  tar -xzf ${BACKUP_DIR}/workspace_backup.tar.gz -C $(dirname ${WORKSPACE})"
```

### 快速清理（仅限开发环境）

```bash
# 警告：仅限开发环境使用！
# 此流程不创建备份，执行后数据将丢失！

# 1. 停止服务
pkill -f openviking-server
sleep 2
pkill -9 -f openviking-server 2>/dev/null || true

# 2. 删除工作区（按需调整路径）
rm -rf ~/.openviking/data

# 3. 清理 PID 文件及临时文件
rm -f ~/.openviking/server.pid

echo "Quick cleanup complete"
```

## 验证与故障排查

### 健康检查

```bash
# 基础健康检查（始终可用）
curl http://localhost:1933/health
# 预期结果：{"status": "ok"}

# 就绪检查（验证各组件）
curl http://localhost:1933/ready
# 预期结果：{"status": "ready", "checks": {"agfs": "ok", "vectordb": "ok", "api_key_manager": "ok"}}

# 通过 CLI 查看系统状态（应已配置 ~/.openviking/ovcli.conf）
ov status
```

### 常见问题与解决方法

#### 问题：服务无法启动

**排查：**
```bash
# 1. 检查端口是否被占用
lsof -i :1933
netstat -tulpn | grep 1933

# 2. 在日志中查找错误
tail -10 ~/.openviking/log/openviking-server.log
tail -100 ~/.openviking/log/openviking.log


# 3. 验证配置文件是否为有效 JSON
python3 -c 'import json, os; json.load(open(os.path.expanduser("~/.openviking/ov.conf"))); print("Config is valid")'

# 4. 检查虚拟环境
source ~/.openviking/ov-venv/bin/activate
which openviking-server
pip list | grep openviking
```

**处理：**
```bash
# 如果端口冲突，可终止占用端口的进程，或改用其他端口
lsof -ti :1933 | xargs kill -9 2>/dev/null || true

# 或改用其他端口启动
nohup openviking-server --port 1934 > ~/.openviking/log/openviking-server.log 2>&1 &
```

#### 问题：API Key 错误

**排查：**
```bash
# 检查配置中的模型提供方以及 API Key 是否已设置
python3 -c '
import json, os
cfg = json.load(open(os.path.expanduser("~/.openviking/ov.conf")))
print("Embedding provider:", cfg.get("embedding", {}).get("dense", {}).get("provider"))
print("VLM provider:", cfg.get("vlm", {}).get("provider"))
print("API keys set:", bool(cfg.get("embedding", {}).get("dense", {}).get("api_key")), bool(cfg.get("vlm", {}).get("api_key")))
'
```

**处理：** 核对 API Key 是否正确、是否具备所需权限、是否已过期，并检查服务到模型提供方接口的网络连通性。

## 前置条件

- 已安装 Python 3.10 或更高版本
- 可使用 uv 包管理器
- 有足够的磁盘空间存储工作区和日志
- 已配置嵌入模型和视觉语言模型（VLM）的 API Key
- 如使用云端模型，可通过网络访问模型提供方
