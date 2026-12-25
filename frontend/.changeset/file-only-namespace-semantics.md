---
'@openviking/react': patch
---

## en-US

Stop the file browser from sending semantic parameters to FILE_ONLY namespaces. v0.6.0 added `viking://buckets`, `upload`, `temp` and `queue` to the namespaces that have no vector index, where the server rejects `include_tags`, `abstract` and `overview` with 400. Expanding such a directory therefore failed with "directory load failed". Listings now omit `include_tags` there, and these directories open with a single summary-less tab instead of requesting L0/L1 summaries.

## zh-CN

文件浏览器不再向 FILE_ONLY 命名空间发送语义参数。v0.6.0 把 `viking://buckets`、`upload`、`temp`、`queue` 与 `system` 归入同一策略，服务端对这些命名空间的 `include_tags`、`abstract`、`overview` 一律返回 400，展开这类目录原本会显示「目录加载失败」。现在列表不再带 `include_tags`，这类目录也直接以没有 L0/L1 摘要的单个页签打开。
