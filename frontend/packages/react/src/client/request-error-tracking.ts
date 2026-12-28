const reportedRequestErrors = new WeakSet<object>();

export function markRequestErrorReported(error: unknown): void {
  if (error && typeof error === 'object') {
    reportedRequestErrors.add(error);
  }
}

export function isRequestErrorReported(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    if (reportedRequestErrors.has(current)) {
      return true;
    }
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
