const VISIBLE_KEY_LENGTH = 3;
const FULLY_MASKED_KEY_LENGTH = 6;
const API_KEY_MASK = '******';

export function maskApiKeyForDisplay(apiKey: string) {
  const key = apiKey.trim();
  if (!key) {
    return '';
  }
  if (key.length <= FULLY_MASKED_KEY_LENGTH || /^\*+$/.test(key)) {
    return API_KEY_MASK;
  }
  return `${key.slice(0, VISIBLE_KEY_LENGTH)}${API_KEY_MASK}${key.slice(-VISIBLE_KEY_LENGTH)}`;
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}

/** 正文及行内代码只显示脱敏值；代码块由专用视图处理占位符。 */
export function remarkMaskApiKey({
  keyToken,
  maskedKey,
}: {
  keyToken: string;
  maskedKey: string;
}) {
  const escapedKey = maskedKey.replace(
    /[&<>"']/g,
    (char) => `&#${char.charCodeAt(0)};`,
  );
  return (tree: MarkdownNode) => {
    function mask(node: MarkdownNode) {
      if (
        (node.type === 'text' ||
          node.type === 'inlineCode' ||
          node.type === 'html') &&
        node.value
      ) {
        node.value = node.value
          .split(keyToken)
          .join(node.type === 'html' ? escapedKey : maskedKey);
      }
      node.children?.forEach(mask);
    }
    mask(tree);
  };
}
