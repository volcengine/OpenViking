import { useEffect, useMemo, useState } from 'react';
import { isOvClientError } from '../../../client/errors.js';
import { OV_PATHS } from '../../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import {
  childDirectoryUri,
  DirectoryFlowError,
} from '../../../components/viking-bot/interaction/directory-state.js';
import { statCompileLocation } from './directory-validation.js';
import { compileTargetError, parseCompileUri } from './uris.js';

function canAddCompileChild(uri: string) {
  const parent = parseCompileUri(uri);
  return Boolean(parent && !compileTargetError(`${parent}/child`));
}

async function writableParent(
  client: OvClient,
  uri: string,
  options: OvRequestOptions,
) {
  if (!canAddCompileChild(uri)) return;
  const directory = await statCompileLocation(client, uri, options);
  if (
    directory?.isDirectory &&
    canAddCompileChild(directory.uri) &&
    ['write', 'manage'].includes(directory.access)
  )
    return directory.uri;
}

export function useWritableTargetParent(
  client: OvClient | undefined,
  uri: string | undefined,
  options: OvRequestOptions | undefined,
) {
  const { baseURL, apiKey, accountId, resourceId, userId, signal } =
    options ?? {};
  const request = useMemo(
    () =>
      client && uri
        ? {
            client,
            uri,
            options: { baseURL, apiKey, accountId, resourceId, userId, signal },
          }
        : undefined,
    [client, uri, baseURL, apiKey, accountId, resourceId, userId, signal],
  );
  const [confirmed, setConfirmed] = useState<typeof request>();

  // Check each newly selected parent; a stale result must not enable creation.
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const requestSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    void writableParent(request.client, request.uri, {
      ...request.options,
      signal: requestSignal,
    })
      .then((parent) => {
        if (parent && !requestSignal.aborted) setConfirmed(request);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [request, signal]);

  return Boolean(request && confirmed === request && !signal?.aborted);
}

export async function createTargetSubdirectory({
  client,
  options,
  parentUri,
  name,
  signal: creationSignal,
  messages,
}: {
  client: OvClient;
  options: OvRequestOptions | undefined;
  parentUri: string;
  name: string;
  signal: AbortSignal;
  messages: { conflict: string; failure: string };
}) {
  const signal = options?.signal
    ? AbortSignal.any([options.signal, creationSignal])
    : creationSignal;
  const scopedOptions = { ...options, signal };
  try {
    const parent = await writableParent(client, parentUri, scopedOptions);
    signal.throwIfAborted();
    if (!parent) throw new DirectoryFlowError('directoryNotWritable');
    const uri = childDirectoryUri(parent, name);
    if (!parseCompileUri(uri))
      throw new DirectoryFlowError('directoryNameInvalid');
    await client.request({
      method: 'POST',
      path: OV_PATHS.fsMkdir,
      body: { uri },
      options: scopedOptions,
    });
    signal.throwIfAborted();
    return uri;
  } catch (cause) {
    if (signal.aborted || cause instanceof DirectoryFlowError) throw cause;
    if (isOvClientError(cause)) {
      if (
        cause.statusCode === 409 ||
        ['CONFLICT', 'ALREADY_EXISTS'].includes(cause.code)
      )
        throw new Error(messages.conflict, { cause });
      if (
        cause.statusCode === 401 ||
        cause.statusCode === 403 ||
        cause.code === 'PERMISSION_DENIED'
      )
        throw new DirectoryFlowError('directoryNotWritable');
    }
    throw new Error(messages.failure, { cause });
  }
}
