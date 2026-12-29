---
description: "介绍 OpenViking SuperAgent 的日常运维：常用管理命令、基于软链的无痛升级与自动回滚、开机自启、多实例隔离、本地控制台、备用 Runtime 故障切换及排障清单。"
---

# 运维

SuperAgent 在本机以常驻守护进程运行，所有版本文件、配置与内置 PM2 状态集中在 `~/.ov-superagent/` 下，与你本机已有的 Node、PM2 和项目仓库互相隔离。

## 常用命令 {#commands}

```bash
ovsa status                         # 查看所有实例的在线状态与渠道健康
ovsa logs [实例]                    # 跟踪指定实例实时日志
ovsa start|stop|restart [实例|console]
ovsa upgrade <实例>|all             # 升级实例或全部实例，加 --wait 跟踪到完成
ovsa job <job-id>                   # 查看交给控制台执行的重启 / 升级任务进度
ovsa setup                          # 新建、编辑或删除实例
ovsa login <渠道> [实例]            # 凭证过期或改密码后重新授权
ovsa autostart enable|disable       # 开启或关闭开机自启
ovsa --lang zh|en                   # 切换命令行界面语言
```

`ovsa restart` 与 `ovsa upgrade` 会交由后台的控制台进程异步执行，终端命令本身很快返回；需要同步观察结果时加上 `--wait`。重启或升级完成后，主人会在主渠道私聊里收到通知及当前版本号；如执行失败，也会收到具体原因与重试指令（即便由实例自己在 Shell 里触发重启，同样会发出通知）。

全局配置文件默认为 `~/.ov-superagent/config.json`。直接改动源码仓库不会影响已安装运行的服务，需要发布新版本后通过 `ovsa upgrade` 更新。

## 升级和回滚 {#upgrade-and-rollback}

```bash
ovsa upgrade bob          # 一个实例
ovsa upgrade all --wait   # 全部实例，等到完成
```

![版本目录结构、无痛升级与启动失败自动回滚：左侧展示 ~/.ov-superagent 下的 releases、current 软链、rollback 指针、config.json 与隔离 pm2 目录；右侧展示下载校验、组件自检、切换软链、逐实例重启以及启动失败自动回滚到上一版本的流程](/superagent/21-upgrade-rollback-topology.zh.svg)

在 macOS / Linux 上，升级由控制台进程自动完成：拉取最新发布的版本包、校验 SHA-256 与文件大小、验证随包附带的 Node、Pi 和 `ovsa` 可执行无误后，将 `~/.ov-superagent/current` 切到新版本，同时把上一个版本保留在 `~/.ov-superagent/rollback`。随后按实例逐个重启；如果某个实例启动失败，自动回滚到 `rollback` 指向的旧版本。整套过程在用户机器上不执行 `npm ci`，也不依赖 git。

实例在用的 Codex 或 Claude Code 不是最新版时，升级会一起更新它，并在通知里写明更新到哪个版本。你关掉了 CLI 自己的更新，或者更新没有成功，就继续用现在的版本。

Windows 走预览版通道，由随版本附带的 PowerShell 安装脚本完成同样的校验与切换，实例启动失败时整体退回上一版本。

如需手动回滚到上一版本：

```bash
# macOS / Linux
ln -sfn "$(readlink ~/.ov-superagent/rollback)" ~/.ov-superagent/current && ovsa restart
```

Windows 上按 `~\.ov-superagent\rollback` 里记录的版本号重新执行安装脚本：

```powershell
& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version <version> -NoSetup
ovsa restart
```

## 开机自启 {#autostart}

```bash
ovsa autostart enable
```

不同平台均以普通用户权限配置自启，不需要 root 或管理员权限：Linux 使用用户级 systemd 单元，macOS 使用 LaunchAgent，Windows 在当前用户的启动文件夹写入启动脚本。在 Linux 服务器上若希望退出 SSH 登录会话后实例继续常驻，额外执行一次 `loginctl enable-linger`。`ovsa setup` 建好第一个实例时会自动开启它。不需要的话运行 `ovsa autostart disable`，之后 setup 不会再打开。

## 多个实例 {#multiple-instances}

一台机器可以同时运行多个角色不同的实例，例如用 `primary` 在内部研发群当协作同事，再起一个 `qa` 实例专门负责外部产品答疑。再次运行 `ovsa setup` 选“新建一个实例”，建好后在飞书私聊里发 `/onboard`，就能把它换成答疑助手。

每个实例各自独立维护 ID、监听端口、数据目录、工作区、OpenViking 配置与用户身份，以及（使用飞书时）各自的飞书应用，彼此互不干扰；它们只共享同一份安装版本、控制台进程与内置 PM2。如果手动编辑了 `config.json` 里的 `agents` 列表，保存后执行 `ovsa start <新实例>` 和 `ovsa restart web` 让新实例和控制台同时生效。

要停用并移除某个实例，在 `ovsa setup` 中选择“删除一个实例”（默认选项为取消，防止误操作）。删除只会移除配置项和运行进程，工作区代码、聊天记录、凭证、OpenViking 记忆和各平台上的机器人本身都会完整保留。

![多实例隔离、本地控制台与备用 Runtime 故障切换：左上对比 primary 与 qa 双实例的隔离边界；右上展示本地控制台 :3737 的各功能视图与远程安全访问方式；底部展示主 Runtime 故障时自动切换 fallbackRuntime 重试及 3+1 后台并发槽配置](/superagent/22-multi-instance-and-failover.zh.svg)

## 本地控制台 {#console}

在浏览器打开 `http://127.0.0.1:3737`，可以在一个界面查看本机所有实例的运行细节：

- **状态**：展示与 `/status` 一致的核心信息，加上健康检查结果与各个渠道的在线状态。
- **会话**：按渠道、群聊和话题回放收发记录；点开任意一条消息可查看 Router 的判断依据、采取的动作、分派给了哪个 Worker 以及最终如何送出。
- **任务**：查看每个后台 Worker 任务的时间线、交付结果与执行会话。
- **活动轨迹**：逐轮检查输入内容、模型思考过程、工具调用明细与实际回复。
- **记忆**：查看对话同步到 OpenViking 的进度、收录的邮件和会议纪要、`SOUL.md` 读取来源，以及每条消息附带的偏好和检索结果。
- **定时器**与**设置**：直接在网页管理定时器，运行与 `ovsa setup` 相同的配置向导，或启停、重启、升级实例。

控制台默认仅监听本机 `127.0.0.1`。部署在远端云主机上时，推荐通过 SSH 端口转发访问：

```bash
ssh -L 3737:127.0.0.1:3737 <服务器>
```

在无法使用 SSH 的环境里，可运行 `ovsa console auth` 为控制台配置 API Key，配置后控制台会监听所有网卡并在访问时校验 Key。该 Key 通过明文 HTTP 传输，跨不可信网络访问时务必放在 TLS 反向代理之后。

## Runtime、模型和后台任务 {#runtime-and-workers}

在主人的私聊中可以随时调整运行引擎和模型：

- **`/runtime`**：查看本机可启动的 Runtime 并切换；切换后新会话自动从 OpenViking 读取近期对话，被打断的未完成消息会转交新引擎继续处理，无需重发。在飞书 `/runtime` 卡片上可以把前台回消息和后台干活分别指定为不同的 Runtime 与模型。
- **`/model`、`/effort`**：调整当前 Runtime 的模型和推理强度，从下一轮生效，不重建当前会话。

后台 Worker 默认提供 **3 个常规并发槽**和 **1 个专供已有任务追问的预留槽**，可通过 `config.json` 里 `env` 下的 `OV_SUPERAGENT_WORKER_SLOTS` 与 `OV_SUPERAGENT_WORKER_RESERVED_SLOTS` 调整（对所有实例生效）。每个 Worker 是独立的 CLI 进程，并发数应结合模型接口限流、机器内存和 CPU 余量设置。调度、目录回收与限流切换机制见 [Router 与 Worker 调度架构](./router-and-workers.md)。

当主模型服务发生网络错误、超时、限流或上游故障时，可配置自动切到备用 Runtime 重试一次，并在默认 10 分钟后切回主 Runtime：

```json
{
  "primaryRuntime": "claude",
  "fallbackRuntime": "codex",
  "fallbackReturnAfterMs": 600000
}
```

## 排障 {#troubleshooting}

| 现象 | 排查步骤 |
| --- | --- |
| 发消息完全没反应 | 先跑 `ovsa status` 看实例是否在线；再请求 `curl http://127.0.0.1:3737/ready`（返回 200 表示至少一个渠道正常运行，`degraded` 会列出出错渠道）；最后看 `ovsa logs <实例>` |
| 群消息没有叫醒它 | 在私聊发送 `/status`，核对该群当前的叫醒档位，以及过去 24 小时仅记作上下文的消息数 |
| 应该回复却没有回复 | 打开本地控制台的“会话”页点开那条消息，直接查看 Router 的决策结果和理由 |
| 渠道凭证过期 | 执行 `ovsa login <渠道>` 重新授权 |
| Runtime 无法启动 | 检查对应 CLI 是否已登录且版本满足要求，见 [安装与配置](./install.md#prerequisites) |
| 模型调用报错 | SuperAgent 会在原对话引用该消息并回复包含真实错误的提示，不会静默吞掉消息 |

SuperAgent 使用随包附带的 PM2，状态目录位于 `~/.ov-superagent/pm2`，与你本机自行安装的 PM2 互不干扰。
