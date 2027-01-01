# Agentic UI

This private package implements React 19 controls for OpenViking. Run the package typecheck and component tests after changing the renderer or editor. Use the editor's visible prompt as its accessible name, preserve multiline and disabled state, and pass log activity through to the message surface. Test focus restoration and cleanup when replacing triggers or changing conversations.

## Built-in STEP preview

The [internal Rust/WASM STEP preview](step/README.md) ships a tracked single-file
worker under `step/prebuilt/ov-cad.js` and is loaded lazily by `FileViewer` and
`FilePreview` with zero host configuration or Rust toolchain requirement.
