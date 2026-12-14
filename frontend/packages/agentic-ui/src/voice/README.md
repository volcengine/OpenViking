# @ark-design/ui/voice

UI 包内独立组织的浏览器语音模块，包含实时双工通话、录音与播放、打断、静音、实时转写和语音识别。源码不依赖 Sender、Arco 或 Runtime，应用自行提供界面、鉴权地址和消息存储。安装和发布均使用 `@ark-design/ui`，没有单独的语音 npm 包。

当前为首发前内部版本，可先构建并使用本地 tarball 验证：

```bash
pnpm --filter @ark-design/ui build
cd packages/ui
npm pack --pack-destination /tmp
```

## React 实时语音

React 18 及以上使用 `@ark-design/ui/voice/react`。接口会在卸载时断开连接，释放录音和播放资源。

```tsx
import { useDoubaoRealtimeVoice } from "@ark-design/ui/voice/react";

function VoiceCall({ resolveUrl }: { resolveUrl: () => Promise<string> }) {
  const voice = useDoubaoRealtimeVoice({ resolveUrl });
  return (
    <section>
      <button onClick={() => void voice.connect().catch(() => undefined)}>开始通话</button>
      <button onClick={() => void voice.disconnect()}>结束通话</button>
      <button onClick={voice.interrupt}>打断</button>
      <button onClick={() => voice.setMicrophoneMuted(!voice.microphoneMuted)}>
        {voice.microphoneMuted ? "开启麦克风" : "关闭麦克风"}
      </button>
      <output>{voice.phase}</output>
      <div aria-live="polite">
        {voice.messages.map(message => <p key={message.id}>{message.text}</p>)}
      </div>
      {voice.error && <p role="alert">{voice.error.message}</p>}
    </section>
  );
}
```

`messages` 中每条记录是当前完整文本，按 `id` 更新即可。`sendText` 已弃用并返回 `false`；Seeduplex 的历史注入不会触发文字提问，键盘文字由应用自己的文字接口处理。

## 语音识别

```tsx
import { useSpeechRecognition } from "@ark-design/ui/voice/react";
import { useState } from "react";

function Dictation({ serviceUrl }: { serviceUrl: string }) {
  const [text, setText] = useState("");
  const speech = useSpeechRecognition({
    serviceUrl,
    onTranscript: update => setText(update.text),
    onError: error => console.error(error.code, error.message),
  });
  return <>
    <button onClick={() => void speech.actions.start()}>开始识别</button>
    <button onClick={() => void speech.actions.stop()}>完成识别</button>
    <button onClick={() => void speech.actions.cancel()}>取消识别</button>
    <p>{text}</p>
    <output>{speech.state.status}</output>
  </>;
}
```

`onTranscript({ text, isFinal })` 返回完整文本；取消不会生成最终转写。草稿合并、取消后恢复和编辑由应用负责。`formatError` 可本地化内置错误消息，无需主题或语言 Provider。

## 无 React 使用

`@ark-design/ui/voice` 子入口不加载 React，也不访问麦克风。普通 JavaScript 应用可使用 `DoubaoRealtimeVoiceSession`：

```ts
import { DoubaoRealtimeVoiceSession } from "@ark-design/ui/voice";

const session = new DoubaoRealtimeVoiceSession({ resolveUrl });
const unsubscribe = session.subscribe(() => render(session.getSnapshot()));
await session.connect();
// 页面销毁时：
unsubscribe();
await session.dispose();
```

浏览器采集需要 HTTPS 或 localhost、麦克风权限和 Web Audio；识别还需要 CompressionStream / DecompressionStream。服务地址由业务后端签发，不要在前端内嵌长期密钥，也不要记录或持久化含凭证的 URL。

## 与 UI 的关系

`@ark-design/ui` 在同一个 npm 包内提供语音模块、`Sender.useVoice` / `useSenderVoice`、输入框草稿适配和可视化控件，现有接入无需修改。仅需要语音能力的应用使用上述子入口，无需导入 Sender 或组件样式。Runtime 旧入口保留兼容；新接入使用 UI 的语音子入口。

本地验证：`pnpm --filter @ark-design/ui test`、`typecheck`、`build`、`test:package` 和 `test:package:voice`。
