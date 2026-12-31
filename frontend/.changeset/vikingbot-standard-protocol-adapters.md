---
'@openviking/react': minor
---

## en-US

Add standard model streaming protocol adapters to `@openviking/react/modules/console` (`readVikingBotOpenAIResponsesEvents`, `readVikingBotAnthropicMessagesEvents`, and `readVikingBotOpenAIChatCompletionsEvents`) along with `VikingBotProtocolStreamInput` and `VikingBotProtocolAdapterOptions`, normalizing OpenAI Responses, Anthropic Messages, and OpenAI Chat Completions SSE streams into `VikingBotChatEvent`.

## zh-CN

在 `@openviking/react/modules/console` 新增三种主流模型流式协议适配器（`readVikingBotOpenAIResponsesEvents`、`readVikingBotAnthropicMessagesEvents`、`readVikingBotOpenAIChatCompletionsEvents`）及类型 `VikingBotProtocolStreamInput`、`VikingBotProtocolAdapterOptions`，将 OpenAI Responses、Anthropic Messages 与 OpenAI Chat Completions 的 SSE 流统一归一化为 `VikingBotChatEvent`。
