---
'@openviking/react': patch
---

## en-US

FileBrowser and FilePreview now include built-in lazy STEP/STP 3D preview backed by an internal Rust/WASM Web Worker, with zero extra host configuration or Rust toolchain requirement. Explicit `fileType` hints (such as `text`) remain respected.

## zh-CN

文件浏览器和文件预览现已内置懒加载 STEP/STP 3D 预览能力（基于内部预构建 Rust/WASM Web Worker），宿主零配置、免装 Rust 工具链即可开箱使用，同时保留显式 `fileType`（如 `text`）的优先级。
