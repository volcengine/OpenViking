---
description: OpenViking SuperAgent 的日常运维：启停与日志、升级和回滚、开机自启、多实例、本地控制台、runtime 切换与后台任务，以及排障。
---

# 运维

## 常用命令 {#commands}

```bash
ovsa status                         # 所有实例的状态
ovsa logs [实例]                    # 跟踪日志
ovsa start|stop|restart [实例|console]
ovsa upgrade <实例>|all             # 升级，--wait 等到结束
ovsa job <job-id>                   # 查看交给控制台的重启/升级任务
ovsa setup                          # 新建、编辑或删除实例
ovsa login <渠道> [实例]            # 凭证过期或改密码后重新授权
ovsa autostart enable|disable       # 开机自启
ovsa --lang zh|en                   # 切换命令行界面语言
```

`ovsa restart` 和 `ovsa upgrade` 交给后台的控制台进程执行，命令本身很快返回；加 `--wait` 等到结束。实例重启或升级完成后，主人会在聊天里收到通知，包括现在的版本号；失败时也会收到原因和重试方法。实例在自己的 shell 里重启自己时也会发这条通知。

配置文件默认是 `~/.ov-superagent/config.json`。改了源码不会影响已安装的服务，要发布新版本后用 `ovsa upgrade` 升级。

## 升级和回滚 {#upgrade-and-rollback}

```bash
ovsa upgrade primary
ovsa upgrade all --wait
```

macOS / Linux 上，控制台读取最新发布版本，下载并校验 SHA-256 和大小，检查附带的 Node、Pi 和 `ovsa` 能正常运行，然后切换 `~/.ov-superagent/current`，上一个版本留在 `~/.ov-superagent/rollback`。实例逐个重启，某个实例起不来就退回上一个版本。用户机器上不跑 `npm ci`，也不需要 git。

Windows 走预览版通道，由随版本附带的 PowerShell 安装脚本完成同样的校验和切换，实例起不来时整体切回上一个版本。

手动回滚：

```bash
# macOS / Linux
ln -sfn "$(readlink ~/.ov-superagent/rollback)" ~/.ov-superagent/current && ovsa restart
```

Windows 上用 `~\.ov-superagent\rollback` 记录的版本号重新运行安装脚本：

```powershell
& ([scriptblock]::Create((irm https://ovrelease.tos-cn-beijing.volces.com/superagent/install.ps1))) -Version <version> -NoSetup
ovsa restart
```

## 开机自启 {#autostart}

```bash
ovsa autostart enable
```

Linux 用用户级 systemd 单元，macOS 用 LaunchAgent，Windows 在当前用户的启动文件夹里放一个脚本，不需要服务或管理员权限。Linux 服务器要在注销后继续运行，还需要 `loginctl enable-linger`。setup 发现自启没开时会顺便问你。

## 多个实例 {#multiple-instances}

一台机器上可以跑多个实例，例如一个在工作群当同事，一个专门答疑。最简单的办法是再跑一次 `ovsa setup` 选“新建”。

每个实例都有自己的 ID、端口、数据目录、工作区、OpenViking 配置，以及（用飞书时）自己的飞书应用，互不影响；它们共用同一个安装版本和控制台。手动改 `config.json` 的 `agents` 后，运行 `ovsa start <新实例>` 和 `ovsa restart web`。

删除实例在 `ovsa setup` 里选“删除”，默认是取消。删除只移除配置和进程，工作区、聊天记录、凭证、OpenViking 记忆和平台上的机器人都会保留。

## 本地控制台 {#console}

浏览器打开 `http://127.0.0.1:3737`，能看到所有实例：

- **状态**：和 `/status` 一样的信息，加上健康检查和各渠道连接情况。
- **会话**：按渠道、会话和话题浏览消息和它的回复，点开某条消息能看到 router 的判断依据、动作、分给哪个 worker、最终怎么发出去。
- **任务**：每个后台任务的时间线、结果和 worker 会话。
- **活动轨迹**：每一轮收到了什么、模型怎么想、调用了哪些工具、发了什么。
- **记忆**：对话同步进 OpenViking 的情况、收录的邮件和会议纪要、Soul 的来源、每条消息附带的偏好和检索结果。
- **定时器**和**设置**：设置页能跑和 `ovsa setup` 一样的向导，也能启停、重启和升级实例。

控制台默认只接受本机访问。在服务器上运行时，用 SSH 转发：

```bash
ssh -L 3737:127.0.0.1:3737 <服务器>
```

没法用 SSH 时，`ovsa console auth` 给控制台设一个 API Key，之后它监听所有网卡并要求输入 Key。Key 走明文 HTTP，在不可信的网络上要放在 TLS 反向代理后面。

## Runtime、模型和后台任务 {#runtime-and-workers}

在主人的私聊里：

- `/runtime` 查看或切换 runtime。只会列出这台机器上能启动的。切换后新会话会带上 OpenViking 里最近的对话，被打断的消息会交给新 runtime 接着处理，不用重发。
- `/model`、`/effort` 只改当前 runtime 的模型和推理强度，下一轮生效，不换会话。
- 前台回消息和后台干活可以用不同的 runtime 和模型，在 `/runtime` 的卡片上分别设置。

后台 worker 默认最多 3 个同时跑，另外留 1 个给已有任务的追问。用环境变量 `OV_SUPERAGENT_WORKER_SLOTS` 和 `OV_SUPERAGENT_WORKER_RESERVED_SLOTS` 调整（写在 `config.json` 的 `env` 里对所有实例生效）。每个 worker 是一个独立的 CLI 进程，加多少要看模型服务的限流、机器的内存和 CPU。

模型服务出错（网络错误、超时、限流、上游故障）时，可以自动换到备用 runtime 重试一次，默认 10 分钟后切回主 runtime。在 `config.json` 的实例里配置：

```json
{
  "primaryRuntime": "claude",
  "fallbackRuntime": "codex",
  "fallbackReturnAfterMs": 600000
}
```

## 排障 {#troubleshooting}

| 现象 | 检查 |
| --- | --- |
| 发消息没反应 | `ovsa status` 看实例是否在线；`curl http://127.0.0.1:3737/ready` 返回 200 表示至少一个渠道在运行，`degraded` 时看是哪个渠道出错；再看 `ovsa logs <实例>` |
| 群消息没叫醒它 | 私聊发 `/status`，看这个群的叫醒档位，以及近 24 小时只记作上下文的消息数 |
| 它该回却没回 | 在控制台“会话”里点开那条消息，看 router 的决定和理由 |
| 凭证过期 | `ovsa login <渠道>` |
| runtime 不可用 | 对应 CLI 是否登录、版本是否满足要求，见[安装与配置](./02-install.md#prerequisites) |
| 模型调用失败 | 它会在原对话里引用那条消息，回一条带真实错误的失败通知，不会静默丢消息 |

SuperAgent 用自带的 PM2，状态放在 `~/.ov-superagent/pm2`，和你自己的 PM2 互不影响。
