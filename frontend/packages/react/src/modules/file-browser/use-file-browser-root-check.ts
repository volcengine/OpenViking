import { useRef } from 'react';
import type { RefObject } from 'react';
import { resolveIdentityLayer } from '../../client/options.js';
import type { OvRequestOptions } from '../../client/types.js';
import {
  needsHomeIdentity,
  resourceUriIdentity,
} from '../../shared/resource-uri.js';
import { isTimeoutReason } from './use-fs-tree-reveal.js';
import { useStableCallback } from './use-stable-callback.js';

function withinRoot(uri: string, root: string) {
  return uri === root || uri.startsWith(root.endsWith('/') ? root : `${root}/`);
}

export function useFileBrowserRootCheck({
  rootUri,
  requestOptions,
  identifyUri,
  resolveHome,
}: {
  rootUri: string;
  requestOptions?: OvRequestOptions;
  identifyUri: (uri: string) => string;
  resolveHome: (signal: AbortSignal) => Promise<string | undefined>;
}) {
  const currentRoot = useRef(rootUri);
  currentRoot.current = rootUri;
  const resolvedIdentity = useStableCallback(async () =>
    JSON.stringify(await resolveIdentityLayer(requestOptions)),
  );

  return useStableCallback(async (uri: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (withinRoot(identifyUri(uri), identifyUri(rootUri))) {
      return true;
    }
    if (!needsHomeIdentity(uri, rootUri)) {
      return false;
    }

    const startedIdentity = await resolvedIdentity();
    signal.throwIfAborted();
    const home = await resolveHome(signal);
    signal.throwIfAborted();
    // A host can change its root or account while the home lookup is in flight.
    if (
      rootUri !== currentRoot.current ||
      startedIdentity !== (await resolvedIdentity()) ||
      rootUri !== currentRoot.current
    ) {
      return false;
    }
    return withinRoot(
      resourceUriIdentity(uri, home),
      resourceUriIdentity(rootUri, home),
    );
  });
}

// Route supersession and a caller AbortError end navigation quietly. A caller
// timeout and other live lookup failures still follow the public error contract.
export async function checkNavigationRoot({
  uri,
  inRoot,
  rootCheck,
  callerSignal,
}: {
  uri: string;
  inRoot: (uri: string, signal: AbortSignal) => Promise<boolean>;
  rootCheck: RefObject<AbortController | null>;
  callerSignal?: AbortSignal;
}) {
  const controller = new AbortController();
  rootCheck.current = controller;
  const signal = callerSignal
    ? AbortSignal.any([controller.signal, callerSignal])
    : controller.signal;
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => (rejectAbort = reject));
  const onAbort = () => rejectAbort(signal.reason);
  try {
    signal.throwIfAborted();
    // Host identity callbacks can keep waiting after navigation has been cancelled.
    signal.addEventListener('abort', onAbort, { once: true });
    const inside = await Promise.race([inRoot(uri, signal), aborted]);
    signal.throwIfAborted();
    return inside;
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
    if (callerSignal?.aborted && isTimeoutReason(callerSignal.reason)) {
      callerSignal.throwIfAborted();
    }
    return false;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (rootCheck.current === controller) {
      rootCheck.current = null;
    }
  }
}
