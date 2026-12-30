import { isOvClientError } from '../../client/errors.js';
import dayjs from 'dayjs';
import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';

interface StatResult {
  isDir?: boolean;
  is_dir?: boolean;
  modTime?: string | number;
  mtime?: string | number;
  updateTime?: string | number;
  expires_at?: string | null;
}

export function isoTimestamp(value: string | number | undefined) {
  if (value == null || (typeof value === 'string' && !value.trim())) return;
  const numeric = Number(value);
  if (numeric === 0) return;
  const time = dayjs(
    Number.isFinite(numeric)
      ? numeric < 1e12
        ? numeric * 1000
        : numeric
      : value,
  );
  return time.isValid() ? time.toISOString() : undefined;
}

/**
 * 读取预览的资源类型与更新时间。已知类型时可与正文并行读取。
 * Reads the type and update time. With a known type, content loads in parallel.
 * A metadata failure does not block content.
 */
export async function readPreviewStat(
  client: OvClient,
  uri: string,
  options: OvRequestOptions,
) {
  try {
    const result = await client.request<StatResult>({
      method: 'GET',
      path: OV_PATHS.fsStat,
      query: { uri },
      options,
    });
    return {
      isDirectory: result?.isDir ?? result?.is_dir,
      updatedAt:
        isoTimestamp(result?.modTime) ??
        isoTimestamp(result?.mtime) ??
        isoTimestamp(result?.updateTime),
      expiresAt: result?.expires_at,
    };
  } catch (error) {
    // A failed lookup can still fall back to reading the body. Only an explicit
    // not-found result establishes that the unknown target has disappeared.
    if (
      isOvClientError(error) &&
      (error.code === 'NOT_FOUND' || error.code === 'HTTP_404')
    )
      return { missing: true as const };
    return undefined;
  }
}

/** 一个带 `AbortError` 名字的错误，交给既有的取消分支处理。 */
/** An error named `AbortError`, for the existing cancellation branch. */
export function abortError(): Error {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

export function toPreviewError(cause: unknown) {
  return cause instanceof Error ? cause : new Error(String(cause));
}
