---
'@openviking/react': patch
---

## en-US

Preserve FileBrowser home-alias lookup errors and honor cancellation and timeouts even while host identity resolution is pending. Keep Console task polling scoped to the hosts that still list a task. Keep keyboard focus on visible task notification controls and use the host theme for the history overlay. Let users confirm a retry of an unacknowledged VikingBot memory extraction, after checking for an existing task.

## zh-CN

保留 FileBrowser home 别名查询的错误。即使宿主身份仍在解析，导航也能及时取消或返回超时错误。Console 只在仍有宿主登记任务时保留其轮询。任务通知的键盘焦点只进入可见控件，历史蒙层跟随宿主主题。VikingBot 记忆抽取请求结果未确认时，先检查已有任务，再允许用户确认重试。
