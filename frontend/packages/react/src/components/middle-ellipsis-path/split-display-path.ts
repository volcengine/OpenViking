const VIKING_URI_PREFIX = 'viking://';

export interface DisplayPathParts {
  text: string;
  protocol: string;
  segments: string[];
  hasTrailingSlash: boolean;
}

/**
 * Split a path into its protocol and levels so the display can drop whole
 * levels instead of characters. The trailing slash is kept because a directory
 * URI and the file URI below it must stay distinguishable.
 */
export function splitDisplayPath(value: string): DisplayPathParts {
  const text = value.trim();
  const hasProtocol = text.startsWith(VIKING_URI_PREFIX);
  const body = hasProtocol ? text.slice(VIKING_URI_PREFIX.length) : text;
  const hasTrailingSlash = body.length > 1 && body.endsWith('/');
  const segments = (hasTrailingSlash ? body.slice(0, -1) : body)
    .split('/')
    .filter(Boolean);

  return {
    text,
    protocol: hasProtocol ? VIKING_URI_PREFIX : '',
    segments,
    hasTrailingSlash,
  };
}
