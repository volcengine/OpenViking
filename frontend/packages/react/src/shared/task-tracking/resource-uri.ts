/**
 * 校验并归一化任务产物的 URI。只允许 `viking://` 协议，拒绝会破坏属性或脚本上下文的字符。
 * 空格是合法的：导入带空格的目录或文件名时，URI 里就会出现空格，早先把它一并拒绝会让
 * 通知上的「查看结果」点了没反应。
 *
 * Validates and normalizes a task artifact URI. Only the `viking://` scheme is allowed, and
 * characters that would break an attribute or a script context are rejected. Spaces are legal:
 * importing a directory or file whose name contains one puts a space in the URI, and rejecting
 * it outright used to make the notice's "view result" do nothing.
 */
export function normalizeTaskUri(value: unknown): string | undefined {
  const uri = typeof value === 'string' ? value.trim() : undefined;
  return uri && /^viking:\/\/[^<>"'`]+$/i.test(uri) ? uri : undefined;
}

/** Read the resource target from a submission or completion payload. */
export function readTaskResourceUri(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return;
  const result = value as Record<string, unknown>;
  for (const field of ['root_uri', 'uri', 'archive_uri', 'to']) {
    const uri = normalizeTaskUri(result[field]);
    if (uri) return uri;
  }
}
