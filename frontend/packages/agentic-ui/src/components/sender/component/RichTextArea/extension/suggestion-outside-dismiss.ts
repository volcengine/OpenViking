import type { PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { exitSuggestion } from "@tiptap/suggestion";

type OutsideDismissOptions = {
  /** 浮层根元素：点击其内部视为面板交互，保持打开 */
  panel: HTMLElement;
  /** 编辑器视图：点击编辑器内部交由 Suggestion 依光标位置自行开合 */
  view: EditorView;
  /** 对应 Suggestion 的 pluginKey，用官方 exitSuggestion 精确关闭该浮层 */
  pluginKey: PluginKey;
};

/**
 * 为基于 @tiptap/suggestion 的浮层补齐「点击浮层与编辑器之外自动关闭」能力。
 *
 * 复用官方 exitSuggestion 而非自造关闭逻辑；与浮层 UI 解耦，仅做副作用监听，
 * 返回卸载函数供 render 生命周期在 onExit 时调用。
 *
 * 关闭判定：
 * 1. 点击浮层内部 —— 用户正在与面板交互，保持打开；
 * 2. 点击编辑器内部 —— 光标移动后由 Suggestion 自身决定开合，避免与选词冲突；
 * 3. 其余任意区域 —— 视为 click outside，关闭浮层。
 */
export function createSuggestionOutsideDismiss({
  panel,
  view,
  pluginKey,
}: OutsideDismissOptions): () => void {
  const doc = panel.ownerDocument ?? document;

  const handlePointerDown = (event: Event) => {
    const target = event.target as Node | null;
    if (!target) {
      return;
    }
    if (panel.contains(target) || view.dom.contains(target)) {
      return;
    }
    exitSuggestion(view, pluginKey);
  };

  // 捕获阶段监听，确保先于列表项等其它 pointerdown 处理完成判定
  doc.addEventListener("pointerdown", handlePointerDown, true);

  return () => {
    doc.removeEventListener("pointerdown", handlePointerDown, true);
  };
}
