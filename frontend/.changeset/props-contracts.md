---
'@openviking/react': minor
---

## en-US

Breaking change. Use selectedKey and onSelectionChange for scope selection, activeKey and onActiveChange for tabs, and onChange for value inputs. Use treeLoading for initial loads, unavailable for unavailable chat input, and excludedActions for toolbar exclusions. Move component overrides to slots. Error fallback components receive a reset prop. The Provider uses baseUrl. Client request options keep baseURL.

## zh-CN

破坏性更新。作用域选择改用 selectedKey 和 onSelectionChange，页签使用 activeKey 和 onActiveChange，输入框使用 value 和 onChange。用 treeLoading 表示树首次加载，unavailable 表示会话输入不可用，excludedActions 列出隐藏操作。区域替换迁至 slots，错误组件接收 reset 参数。Provider 使用 baseUrl，客户端请求选项保留 baseURL。
