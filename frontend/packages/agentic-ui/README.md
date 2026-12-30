# Agentic UI

This private package implements React 19 controls for OpenViking. Run the package typecheck and component tests after changing the renderer or editor. Use the editor's visible prompt as its accessible name, preserve multiline and disabled state, and pass log activity through to the message surface. Test focus restoration and cleanup when replacing triggers or changing conversations.

## Optional STEP preview

The [source-only Rust and Worker preview](step/README.md) is restricted to
supported parts and nested assemblies. The host explicitly opts in before mounting the
viewer. Keep generated assets out of the default React package.
