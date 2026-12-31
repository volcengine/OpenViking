---
name: openviking-rule-search
description: 检索适用于拟执行操作或拟给出答复的有效 OpenViking 规则。需要根据已保存的政策或约束核对任务时使用。
metadata:
  vikingbot:
    always: true
---

# 检索 OpenViking 规则

在 `task_context` 中说明目标、对象、计划执行的操作、已知事实和可能影响判断的未知项。写明可能触发规则或例外的事实。

## 检索适用规则

使用已获授权的连接，确认连接指向目标 OpenViking 实例并使用预期的用户身份。不要在命令、日志或对话中暴露凭据。

- **Python SDK**：在已初始化的 `SyncHTTPClient` 上调用 `client.rule_search(task_context=task_context)`。如果是新建客户端，先调用 `client.initialize()`，用完后调用 `client.close()`。使用 `AsyncHTTPClient` 时，对这些调用使用 `await`。
- **HTTP**：使用宿主环境中已认证的客户端向 `POST /api/v1/rules/search` 发送请求，将任务上下文放入 JSON 请求体，并读取响应中的 `result` 字段。

  ```json
  {"task_context":"Delete a generated report. The owner has not confirmed deletion."}
  ```

如果没有可用的已授权连接或请求失败，请说明未能完成核对。不要用通用搜索代替规则检索，也不要假定没有适用规则。

## 应用检索结果

- 阅读 `rendered`，并检查结果中是否有 `warning`。`rules` 为空列表表示本次检索没有匹配到有效规则。
- 若返回不完整或输出被截断，按 URI 读取缺失的规则，或分段检查已保存的结果。若仍无法完成核对，暂停拟执行的操作。
- 根据已知事实逐条判断 `applies_when` 和 `exception`。检索命中不能证明未知事实成立；应遵循所有适用约束。
- 重要事实发生变化，或先前结果已不在当前上下文中时，重新检索。
