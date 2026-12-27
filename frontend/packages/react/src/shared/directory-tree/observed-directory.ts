/** Keep using the listed spelling of a directory when an alias resolves to it. */
export function observedDirectory(
  directories: object,
  uri: string,
  identifyUri: (uri: string) => string,
) {
  const canonical = identifyUri(uri);
  return (
    Object.keys(directories).find((key) => identifyUri(key) === canonical) ??
    uri
  );
}
