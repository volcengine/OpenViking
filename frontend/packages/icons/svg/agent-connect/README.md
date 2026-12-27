# AgentConnect icons

These icons are exported from the designer-supplied AgentConnect design.

The runtime catalog loads the list and detail icons from `https://docs.openviking.net/agents/image/agent-connect/`. The SVGs here retain the original artwork and its provenance.

The nine catalog icons, Codex detail icon and copy icon preserve the supplied artwork, crops and geometry. Embedded raster payloads are reduced to at most 96 × 96 pixels (above twice the displayed size), and SVG IDs are prefixed by filename to avoid collisions between different icons.

The copy icon uses `currentColor`: it follows theme text colors in code-block actions and the on-primary color in the full-guide button, remaining visible in both themes.

The MCP, CLI, API and SDK SVGs preserve the `GenericIcon` artwork from the console reference implementation (`src/pages/ConnectAgent/connectAgentUi.tsx`). In the catalog they use CSS masks so they follow the surrounding text color.

DeepSeek Harness, DeerFlow, pi, ZCode and Kimi Code use the original PNG logos from [the local agent catalog](../../../../../docs/images/agents/image), which are also used by the console reference. Each is resized to 96 × 96 pixels and embedded as an SVG alpha mask to preserve the monochrome silhouette.

Agent logos remain their respective owners' marks. No new icon package or external CDN is required.

The eye and eye-invisible SVGs reuse Arco Design's `IconEye` and `IconEyeInvisible` paths from the console reference. They are bundled locally under the [Arco MIT notice](../../../react/LICENSE.arco-design). Copy buttons reuse the existing copy artwork and the scope-switcher check icon for success feedback.

Codex's connected outer white backdrop is made transparent while its internal white symbol is retained. Its list icon uses no multiply blending, and the detail outline reads the component's theme border variable so both variants work on dark backgrounds.
