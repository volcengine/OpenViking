import { isOvClientError } from '../../../client/errors.js';
import { OV_PATHS } from '../../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import { parseCompileUri } from './uris.js';
import { isSystemUri } from '../../../shared/resource-uri.js';

/** One directory name inside the parent; anything path-like is rejected before the request. */
export const childDirectoryUri = (parent: string, name: string) => {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    /[\\/?#%]/.test(trimmed)
  )
    return;
  const base = parent.replace(/\/+$/, '');
  if (!parseCompileUri(base) || isSystemUri(base)) return;
  return `${base}/${trimmed}`;
};

/**
 * `mkdir` creates the directory itself; a name collision is the tool's own answer, not a silent
 * overwrite. The caller presents the failure inline and keeps the dialog open for a retry.
 */
export async function createCompileDirectory(
  client: OvClient,
  uri: string,
  options: OvRequestOptions | undefined,
): Promise<'created' | 'exists' | 'failed'> {
  if (!parseCompileUri(uri) || isSystemUri(uri)) return 'failed';
  try {
    await client.request<unknown>({
      method: 'POST',
      path: OV_PATHS.fsMkdir,
      body: { uri },
      options,
    });
    return 'created';
  } catch (error) {
    if (isOvClientError(error)) {
      if (error.statusCode === 409 || error.code === 'CONFLICT')
        return 'exists';
    }
    return 'failed';
  }
}
