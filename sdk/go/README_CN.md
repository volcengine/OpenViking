# OpenViking Go SDK

Go SDK 是面向 OpenViking Server 的 HTTP 客户端，作为独立 Go module 放在主仓库 `sdk/go` 下。

```bash
go get github.com/volcengine/OpenViking/sdk/go
```

## 初始化

```go
client, err := openviking.NewClient(openviking.Config{
    BaseURL: "http://localhost:1933",
    APIKey:  "your-key",
    Timeout: 120 * time.Second,
})
if err != nil {
    log.Fatal(err)
}
defer client.CloseIdleConnections()
```

Go SDK 发送的身份请求头与 Python HTTP client 一致：

| Config 字段 | HTTP Header |
|-------------|-------------|
| `APIKey` | `X-API-Key` |
| `Account` | `X-OpenViking-Account` |
| `User` | `X-OpenViking-User` |
| `ActorPeerID` | `X-OpenViking-Actor-Peer` |

普通 `api_key` 部署下只需要设置 `APIKey`，服务端会从 API key 推导 account/user 身份。只有在 trusted 部署或网关显式透传租户身份时，才需要设置 `Account` 和 `User`。

Go SDK 不保留旧 `agent_id` 兼容路径。

## 请求级配置

复用基础 client，并为每个业务请求派生轻量视图，用于日志串联或在 `trusted` / 网关透传场景下按请求切换 `User` 和 `ActorPeerID`：

```go
requestClient := client.WithOptions(openviking.ClientOptions{
    RequestID:   businessRequestID,
    User:        agentUserID,
    ActorPeerID: actorPeerID,
})

results, err := requestClient.Find(ctx, "部署文档", nil)
```

该视图会在所有 OpenViking 调用中按需覆盖 `X-Request-ID`、`X-OpenViking-User` 和
`X-OpenViking-Actor-Peer`。它与基础 client 共享 `http.Client` 和连接池，不修改基础
client。只需在基础 client 上调用 `CloseIdleConnections`。
字段为空串或纯空白时，不设置请求级覆盖，保留基础 client 原有配置（包括 `ExtraHeaders`）。

## 图片检索示例

`FindOptions.Image` 和 `SearchOptions.Image` 支持本地路径、`viking://`、`http(s)://` 或 `data:image` URI；本地图片会在 SDK 内转成 base64 data URI，HTTP 请求体仍发送服务端字段 `image_url`。

```go
// 本地图片以图搜图
imageResults, err := client.Find(ctx, "", &openviking.FindOptions{
    TargetURI: "viking://resources/images",
    Image:     "./query.png",
    Limit:     5,
})

// 已入库图片作为查询图
storedImageResults, err := client.Find(ctx, "", &openviking.FindOptions{
    TargetURI: "viking://resources/images",
    Image:     "viking://resources/images/cat.png",
    Limit:     5,
})

// 图文联合检索
similarPosters, err := client.Search(ctx, "红色海报风格", &openviking.SearchOptions{
    TargetURI: "viking://resources/images",
    Image:     "./poster.png",
    Limit:     5,
})
_, _, _ = imageResults, storedImageResults, similarPosters
```

## 关键词检索示例

在支持 BM25 的后端上，可以通过 `SearchOptions.Args` 调整关键词检索参数。

```go
matches, err := client.Search(ctx, "OAuth token", &openviking.SearchOptions{
    SearchType:        "keywords",
    IncludeProvenance: openviking.Bool(false),
    ReadContent:       openviking.Bool(false),
    Args:              map[string]any{"bm25_k1": 1.2, "bm25_b": 0.75, "post_process_input_limit": 100},
})
_, _ = matches, err
```

## 已实现接口

| 模块 | Go 方法 |
|------|---------|
| 资源和技能导入 | `AddResource`, `AddSkill`, `WaitProcessed` |
| 技能管理 | `ListSkills`, `FindSkills`, `ValidateSkill`, `GetSkill`, `UpdateSkill`, `DeleteSkill` |
| MCP Server 与实时上下文 | `AddMCP`, `RemoveMCP`, `ListMCPs`, `FindMCPTools`, `ValidateMCP`, `GetMCP`, `SyncMCP`, `GetMCPStatus`, `InvokeMCPTool`, `MountMCPTool`, `BatchMountMCPTools`, `UnmountMCPTool`, `BatchUnmountMCPTools`, `ListMCPMounts` |
| Watch 管理 | `ListWatches`, `GetWatch`, `UpdateWatch`, `DeleteWatch`, `TriggerWatch` |
| 文件系统和内容 | `List`, `Tree`, `Stat`, `Attrs`, `Mkdir`, `Remove`, `Move`, `Read`, `Abstract`, `Overview`, `Write`, `SetTags`, `Reindex` |
| 检索 | `Find`, `Search`, `Grep`, `Glob` |
| 会话和任务 | `CreateSession`, `ListSessions`, `GetSession`, `UpdateSessionConfig`, `SessionExists`, `GetSessionContext`, `GetSessionArchive`, `DeleteSession`, `AddMessage`, `BatchAddMessages`, `CommitSession`, `GetTask`, `ListTasks` |
| OVPack | `ExportOVPack`, `BackupOVPack`, `ImportOVPack`, `RestoreOVPack` |
| 系统和 observer | `Health`, `CheckConsistency`, `GetStatus`, `IsHealthy`, `QueueStatus`, `VikingDBStatus`, `ModelsStatus` |
| 管理接口 | `AdminCreateAccount`, `AdminCreateAccountWithOptions`, `AdminListAccounts`, `AdminGetAccount`, `AdminDeleteAccount`, `AdminRegisterUser`, `AdminRegisterUserWithOptions`, `AdminListUsers`, `AdminGetUser`, `AdminRemoveUser`, `AdminSetRole`, `AdminRegenerateKey`, `AdminRegenerateKeyWithOptions` |

`RemoveMCP(ctx, "weather", &RemoveMCPOptions{TargetURI: "viking://agent/tools", Unmount: true})`
先删除关联实时上下文节点，再删除 MCP。未启用 `Unmount` 时，存在挂载就拒绝删除。
原先直接传入的目标 URI 字符串改为通过 `RemoveMCPOptions.TargetURI` 指定；不传选项的调用不变。

`ListMCPMounts(ctx, "weather", "", &ListMCPMountsOptions{TargetURI: "viking://resources/live", Offset: 100, Limit: 25})`
支持筛选和分页查询实时上下文挂载。原先直接传入的目标 URI 字符串改为通过
`ListMCPMountsOptions.TargetURI` 指定；不传选项的调用不变。

`Grep` 和 `GrepMulti` 保留每条命中的 `size`，表示解密后完整文件的字节数。返回 map 中的 JSON 数字解码为 `float64`；大小未知时为 `nil`，旧版服务可能省略字段。

## 暂未实现接口

Go SDK v1 的边界是对齐当前 Python HTTP client，不覆盖所有 server 路由。

| 模块 | 原因 |
|------|------|
| 旧 `agent_id` 兼容 | 新 SDK 只使用 `ActorPeerID`。 |
| Privacy config 路由 | 当前属于 server-only 管理面，Python HTTP client 未公开。 |
| Metrics endpoint | Prometheus 文本抓取端点，不是标准 JSON SDK API。 |
| Console/debug/backend-sync/session tool-result 等端点 | 属于运维或 server-only 能力，未纳入 Python HTTP client parity。 |

## 管理用户配置

创建用户时如需写入初始服务端用户配置，使用 options 版本。普通 add 调用不需要 SDK 侧默认值；省略 `To` / `TargetURI`，让服务端解析用户和部署默认值。

```go
seed := "alice-seed"
_, err := client.AdminRegisterUserWithOptions(ctx, "acme", "alice", "user", &openviking.AdminRegisterUserOptions{
    Seed: &seed,
    UserConfig: map[string]any{
        "add_targets": map[string]any{
            "resource_uri": "viking://~/resources/project-a",
            "skill_uri":    "viking://~/skills",
        },
    },
})

newSeed := "alice-new-seed"
_, err = client.AdminRegenerateKeyWithOptions(ctx, "acme", "alice", &openviking.AdminRegenerateKeyOptions{
    Seed: &newSeed,
})
```

传入 `Seed` 时，返回的 API Key 会基于 `sha256(user_id + "\0" + seed)` 生成；省略时仍使用随机生成逻辑。
使用 `nil` 表示不传 `Seed`；传入字符串指针表示显式发送 seed，包括会被服务端拒绝的空字符串。

## 技能和 Watch 示例

导入默认返回 `task_id`。通过 `client.GetTask(ctx, taskID)` 查询状态。
`AddSkill` 和 `UpdateSkill` 也接受内联 Markdown 字符串，内容可以超过本地文件名长度限制。

```go
skill, err := client.AddSkill(ctx, "./skills/search-web", nil)
if err != nil {
    return err
}
fmt.Println(skill["task_id"])
```

任务为 `completed` 后再检索导入的技能：

```go
skills, err := client.ListSkills(ctx, nil)
found, err := client.FindSkills(ctx, "search the web", &openviking.FindSkillsOptions{
    Limit: 5,
})
_, _ = skills, found
```

MCP Server 注册、工具发现和实时上下文挂载：

```go
_, err := client.AddMCP(
    ctx,
    "weather",
    "https://mcp.example.com/api",
    map[string]string{"Authorization": "Bearer token"},
)
// 工具摘要和索引默认在后台继续处理。
// 需要等待完成时，在最后传入 &openviking.WaitOptions{Wait: true}。
tools, err := client.FindMCPTools(ctx, "当前天气", 5)
mounted, err := client.MountMCPTool(
    ctx,
    "viking://agent/tools/weather/current.json",
    "viking://resources/arranger/beijing-weather.md",
    "北京天气",
    &openviking.MountMCPToolOptions{
        Description:    openviking.String("北京区域的实时天气。"),
        TimeoutSeconds: 60,
        Arguments:      map[string]any{"city": "Beijing"},
        Tags:           []string{"project=weather", "kind=live-context"},
        Wait:           true,
    },
)
batchMounted, err := client.BatchMountMCPTools(ctx, []openviking.MCPToolMount{
    {
        ToolURI:   "viking://agent/tools/weather/current.json",
        NodeURI:   "viking://resources/arranger/shanghai-weather.md",
        Title:     "上海天气",
        Arguments: map[string]any{"city": "Shanghai"},
    },
}, &openviking.WaitOptions{Wait: true})
batchUnmounted, err := client.BatchUnmountMCPTools(
    ctx,
    []string{"viking://resources/arranger/shanghai-weather.md"},
    &openviking.WaitOptions{Wait: true},
)
syncResult, err := client.SyncMCP(ctx, "weather")

_, _, _, _, _, _ = tools, mounted, batchMounted, batchUnmounted, syncResult, err
```

`AddResource` 在 `WatchInterval > 0` 时会创建 watch；已有任务可用专用 watch 方法管理：

```go
watches, err := client.ListWatches(ctx, &openviking.ListWatchesOptions{
    ActiveOnly: true,
})
updated, err := client.UpdateWatch(ctx, openviking.UpdateWatchOptions{
    ToURI:         "viking://resources/docs",
    WatchInterval: openviking.Float64(30),
    IsActive:      openviking.Bool(true),
})
triggered, err := client.TriggerWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/docs",
})
_, _, _ = watches, updated, triggered
```

## 验证脚本

编辑 `examples/basic_usage/main.go` 顶部常量：

```go
const (
    baseURL = "http://localhost:1933"
    apiKey  = "your-key"
)
```

运行：

```bash
cd sdk/go
go run ./examples/basic_usage
```

脚本会创建一个临时 Markdown 文件，导入为 OpenViking resource，读取并更新内容，执行语义检索，验证 watch 和 skill 管理接口，然后创建多消息 session、commit、轮询记忆抽取任务，并检索用户记忆和 peer-scoped 记忆。

## 测试

```bash
cd sdk/go
go test ./...
```
