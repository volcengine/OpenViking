---
name: add-rules
description: 用户要求添加规则或导入政策时，调用编译 API，将长期有效的约束写入 OpenViking 规则目录。不用于记录偏好、事实或检索规则。
---

# 添加规则

## 目标

调用 `POST /api/v1/compile`，将 `to` 设为 `viking://~/memories/rules`，把用户授权的长期约束编译成 OpenViking 规则，再核对任务结果和实际保存的规则。

## 操作步骤

1. 确认用户提供的规则文本或政策来源，以及要连接的 OpenViking 实例。上传、编译、轮询和验证全程使用同一实例和身份。
2. 为整个流程选择一种调用方式，不要混用：
   - **CLI**：适用于直接提供的规则文本和已有的资源 URI。
   - **Python SDK**：智能体使用 Python 且可使用 OpenViking SDK 时，使用 SDK 方法上传来源、提交编译、轮询任务并读取结果。
   - **HTTP**：其他语言或通用智能体可使用 HTTP 接口完成上述步骤。
3. 提供规则文本、来源，或两者都提供。不要传入 `skill`、`args`、`compile_name` 或 `Idempotency-Key`。保留来源中的义务、适用条件、例外、阈值和标识符，不要自行补写政策。
4. 仅按所选方式调用，注意不同方式的参数结构：

   **CLI**

   ```sh
   ov compile --to viking://~/memories/rules --from viking://resources/team-policy
   ```

   可重复使用 `--from` 传入多个资源，或通过 `--instruction` 直接传入规则。用 `ov task status "$task_id"` 轮询，用 `ov read "$uri"` 读取保存的文件。

   **Python SDK**

   在 `options` 中传入 `sources`。来源可以是本地文件或目录路径、远程 URL、资源 URI，也可以是用于配置高级选项的字典。SDK 会自动上传本地路径指向的内容。

   ```python
   task = client.rule_compile(
       instruction="Compile the supplied policy into durable Rules.",
       options={
           "sources": [
               "/local/path/policy.md",
               "https://example.org/policy.md",
               "viking://resources/team-policy",
           ]
       },
   )
   task_id = task["task_id"]
   ```

   用 `client.get_task(task_id)` 轮询，用 `client.read_raw(uri)` 读取保存的内容。

   **HTTP**

   将 `to`、`instruction` 和 `from` 直接放在 JSON 请求体中。已有资源可表示为 `viking://` URI 字符串或 `{"resource_uri": "..."}` 对象。远程 URL 使用 `path`；本地内容先上传至 `POST /api/v1/resources/temp_upload`，再使用返回的 `temp_file_id`。

   ```json
   {
     "to": "viking://~/memories/rules",
     "instruction": "Compile the supplied policy into durable Rules.",
     "from": [
       "viking://resources/team-policy",
       {"path": "https://example.org/policy.md"},
       {"temp_file_id": "tmp_xxx", "source_name": "policy.md"}
     ]
   }
   ```

   将请求体提交至 `POST /api/v1/compile`，切勿直接向此接口传入客户端本地路径。轮询 `GET /api/v1/tasks/{task_id}`，并通过 `GET /api/v1/content/read?uri=...&raw=true` 读取保存的内容。

   保留返回的 `task_id`。请求被接受并不代表编译已完成。
5. 持续轮询同一任务，直到任务完成、失败或取消。不要重新提交请求来查询进度。
6. 检查 `result.operations`、`written_uris` 和 `write_result`。区分实际保存的规则与 NOOP、UNCERTAIN、REJECT 结果；任务完成不一定产生新规则。
7. 仍用同一调用方式回读有代表性的规则及其场景（Scenario），核对政策文本和依据。确认 `rules/<scenario_id>/abstract.md` 保存场景元数据，而各条规则以 `<atomic_id>.md` 直接保存在同一目录。报告任务 ID、实际变更、有代表性的 URI 和待定事项。

## 注意事项

- 仅编译长期有效的约束，不要把偏好、事实或单次任务建议当成规则。
- 若原文给出了适用条件，应如实填写 `applies_when`，不要留空。空值表示除 `exception` 指明的例外外，规则始终适用，而不是条件未知。
- 仅在用户明确授权时请求变更规则状态。只有用户明确要求删除、丢弃规则或将其移入回收站时，才使用 ARCHIVE。要求暂停、禁用、停用、退役、不再适用或停止使用，而无删除意图时，使用 PAUSE。已归档的规则视为逻辑删除，不再作为编译候选，也不能通过编译恢复。
- 使用客户端连接配置，不要使用服务端的模型凭据。请求失败时不要切换实例，也不要暴露凭据。
- API 最多接受 16 个来源，`instruction` 最多 64000 个字符；来源收集阶段最多读取 128 个文件、128000 个字符。材料超限时，拆成各自包含完整条件与例外的独立政策，不要默默省略内容。
- 编译需要可读文本，不要提交图像、音频或视频作为来源。
- 请求失败或状态未知时，先检查已有任务和保存的文件，再决定是否重试。后续编译失败不会回滚已经导入的资源。
- 刚写入就搜索不到，不代表写入失败；语义索引可能仍在构建。
