/**
 * Bytes in and out of a hook process.
 *
 * In: a UTF-8 byte order mark is dropped. Windows PowerShell 5.1 prefixes one
 * when a wrapper sets `$OutputEncoding` to UTF-8 (Cursor's does), and
 * `JSON.parse` rejects it, which used to turn the whole payload into `{}`.
 *
 * Out: JSON with every non-ASCII character written as a `\uXXXX` escape. It
 * is the same JSON value, and it survives a host or shell that decodes the
 * hook's stdout with an ANSI code page instead of UTF-8.
 */

/** Text with a leading UTF-8 byte order mark removed. */
export function stripBom(text) {
  const value = String(text ?? "");
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/** Decode hook stdin bytes as UTF-8 without a byte order mark. */
export function decodeHookInput(buffer) {
  return stripBom(Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer ?? ""));
}

/** JSON.stringify, then every UTF-16 code unit above 0x7e as `\uXXXX`. */
export function stringifyHookJson(value) {
  const json = JSON.stringify(value);
  if (json === undefined) return json;
  // No `u` flag: an astral character is matched as its two surrogate code
  // units, and each becomes its own escape, as JSON requires.
  return json.replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
