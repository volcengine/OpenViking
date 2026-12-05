import { useCallback } from 'react';
import type { OvClient } from '../../../client/types.js';
import type {
  FileBrowserAclContext,
  FileBrowserAclOptions,
} from '../acl-types.js';
import { readPermission } from './acl-client.js';
import { isAclTarget } from './acl-model.js';

export function useAclPermission({
  context,
  permissionClient,
  resolver,
  aclEnabled,
  readOnly,
}: {
  context?: FileBrowserAclContext;
  permissionClient: OvClient | null;
  resolver?: FileBrowserAclOptions['resolvePermission'];
  aclEnabled: boolean;
  readOnly?: boolean;
}) {
  const loadPermission = useCallback(
    async (target: string, requestSignal: AbortSignal) => {
      if (!context || !permissionClient) {
        return undefined;
      }
      const { signal: inheritedSignal } = context.requestOptions;
      const signal = inheritedSignal
        ? AbortSignal.any([requestSignal, inheritedSignal])
        : requestSignal;
      const requestOptions = { ...context.requestOptions, signal };
      signal.throwIfAborted();
      const level = await (resolver
        ? resolver(target, { client: permissionClient, requestOptions })
        : readPermission(permissionClient, target, requestOptions));
      signal.throwIfAborted();
      return level;
    },
    [context, permissionClient, resolver],
  );
  const checkWrite = useCallback(
    async (target: string, requestSignal: AbortSignal) => {
      if (readOnly) {
        return false;
      }
      if (
        !aclEnabled ||
        (target !== 'viking://resources' && !isAclTarget(target))
      ) {
        return true;
      }
      const level = await loadPermission(target, requestSignal);
      return level === 'write' || level === 'manage';
    },
    [aclEnabled, loadPermission, readOnly],
  );
  return { checkWrite, loadPermission };
}
