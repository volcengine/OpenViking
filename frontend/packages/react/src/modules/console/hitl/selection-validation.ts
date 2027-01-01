import type { CompilePickerScope } from './picker-fields.js';
import { statCompileLocation } from './directory-validation.js';
import { parseCompileUri, parseSourceUris } from './uris.js';
import { isSystemUri } from '../../../shared/resource-uri.js';

export async function checkCompileSelection(
  scope: CompilePickerScope,
  type: 'compile_source' | 'compile_skill',
  value: string,
  validationSignal: AbortSignal,
) {
  if (!scope.client) return;
  const skill = type === 'compile_skill';
  const uris = skill
    ? [parseCompileUri(value)].filter((uri): uri is string => Boolean(uri))
    : (parseSourceUris(value) ?? []);
  const signal = scope.requestOptions?.signal
    ? AbortSignal.any([scope.requestOptions.signal, validationSignal])
    : validationSignal;
  const client = scope.client;
  const results = await Promise.all(
    uris.map(async (uri) => {
      try {
        const entry = await statCompileLocation(client, uri, {
          ...scope.requestOptions,
          signal,
        });
        return (
          entry &&
          (skill || !isSystemUri(entry.uri)) &&
          !['denied', 'container'].includes(entry.access) &&
          entry.isDirectory === !(skill && uri.endsWith('/SKILL.md'))
        );
      } catch {
        return false;
      }
    }),
  );
  signal.throwIfAborted();
  if (!uris.length || results.some((valid) => !valid))
    return skill ? 'skillCheckFailed' : 'sourceCheckFailed';
}
