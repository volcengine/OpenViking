import type { Spec } from './event-spec.js';
import type { RenderFault } from './views.js';
export type RenderEvents = {
  readonly file_tree_render_error: Spec<'FileTree', RenderFault>;
  readonly file_preview_render_error: Spec<'FilePreview', RenderFault>;
  readonly command_console_render_error: Spec<'CommandConsole', RenderFault>;
  readonly agent_connect_render_error: Spec<'AgentConnect', RenderFault>;
  readonly viking_bot_render_error: Spec<'VikingBot', RenderFault>;
  readonly file_browser_render_error: Spec<'FileBrowser', RenderFault>;
  readonly console_render_error: Spec<'Console', RenderFault>;
  readonly scope_cascade_render_error: Spec<'ScopeCascade', RenderFault>;
};
