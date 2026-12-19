/**
 * 剪贴板写入。安全上下文走异步接口；内网 http 地址上浏览器不暴露该接口，
 * 退回隐藏输入框加 execCommand，并在同一次点击手势内同步完成。
 *
 * Clipboard writes: the async API in secure contexts, and a hidden-field
 * execCommand fallback where the API is missing (plain-http intranet origins).
 * The fallback runs synchronously so the click's user activation still applies.
 */
export async function writeTextToClipboard(value: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Permission denied or a non-secure origin: fall through to the legacy path.
    }
  }
  if (!writeWithHiddenField(value)) {
    throw new Error('Clipboard write failed');
  }
}

/** 隐藏输入框写入，返回是否成功。Writes through a throwaway field. */
function writeWithHiddenField(value: string): boolean {
  if (typeof document === 'undefined') return false;
  // 没有遗留接口时不碰焦点，避免为一条走不通的路径打断当前交互。
  // Without execCommand there is nothing to fall back to, so leave focus alone.
  if (typeof document.execCommand !== 'function') return false;
  const focused = document.activeElement;
  const selection = document.getSelection();
  const ranges: Range[] = [];
  if (selection) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      ranges.push(selection.getRangeAt(index));
    }
  }
  const field = document.createElement('textarea');
  field.value = value;
  field.setAttribute('readonly', '');
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(field);
  let copied = false;
  try {
    field.focus();
    field.select();
    field.setSelectionRange(0, value.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    field.remove();
  }
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  if (selection) {
    selection.removeAllRanges();
    for (const range of ranges) selection.addRange(range);
  }
  return copied;
}
