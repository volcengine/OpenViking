---
'@openviking/react': minor
---

## en-US

Breaking change. The context picker is now internal. Use VikingBotInteraction with customOption.directoryPicker, or FileTree for your own dialog. Pair Console mode with onModeChange. Use defaultMode for a local initial choice. Host tasks can now use native polling without a custom service.

## zh-CN

破坏性更新。目录选择器改为内部实现。通过 VikingBotInteraction 的 customOption.directoryPicker 选择目录，自有弹窗使用 FileTree。Console 受控 mode 与 onModeChange 配对，非受控初值使用 defaultMode。登记宿主任务无需自定义服务即可使用原生轮询。
