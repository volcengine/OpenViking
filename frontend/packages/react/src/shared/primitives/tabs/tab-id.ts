/** Preserve opaque keys. Whitespace splits IDREFs and literal percent signs must not collide with escapes. */
export function tabDomId(prefix: string, key: string) {
  return (
    prefix + '-' + key.replace(/[%\s]/gu, (char) => encodeURIComponent(char))
  );
}
