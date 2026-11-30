---
'@openviking/react': patch
---

## en-US

A failed attachment now turns its whole tag into a warning — the file name and a short status word go red, the border and background stay light so a long list does not read as a wall of red — and the full server reason moves into a tooltip on hover. The request identifier the server appends to its message is dropped before display: it is a support handle the uploader cannot act on, and the error object still carries it for logging.

## zh-CN

上传失败的附件现在把整条标签变为警告态——文件名与短状态词转红，边框和底色保持浅色，避免多条失败时整片发红——完整服务端原因移到悬停 tooltip 中。服务端拼在消息末尾的请求标识在展示前被去掉：那是上传者无法处理的排查句柄，错误对象本身仍保留它供日志使用。
