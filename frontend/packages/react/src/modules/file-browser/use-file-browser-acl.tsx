import { useAclManager } from './acl/use-acl-manager.js';
import { useMessage } from '../../shared/feedback/use-message.js';
import { AclPermissionError } from './acl/acl-permission-error.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useOvClient,
  useOvIdentity,
  useOvSignal,
} from '../../client/provider.js';
import type { FileBrowserAclProps } from './acl/acl-hook-props.js';
import type { FileBrowserAclLevel } from './acl-types.js';
import { AclModal } from './acl/acl-modal.js';
import { AclTag } from './acl/acl-tag.js';
import { aclLabels } from './acl/acl-labels.js';
import { useAclPermission } from './acl/use-acl-permission.js';
import { isAclTarget } from './acl/acl-model.js';
import { scopeKeyOf } from '../../shared/request/fs-scope.js';

export function useFileBrowserAcl({
  uri,
  acl,
  readOnly,
  locale,
  labels,
  requestOptions,
  refreshGeneration: revision,
  refresh,
}: FileBrowserAclProps) {
  const client = useOvClient();
  const permissionClient = useOvClient('local');
  const identity = useOvIdentity(requestOptions);
  const inheritedSignal = useOvSignal();
  const signal = requestOptions?.signal ?? inheritedSignal;
  const options = typeof acl === 'object' ? acl : undefined;
  const key = scopeKeyOf(client, requestOptions, uri ?? undefined);
  const [access, setPermission] = useState<{
    key: string;
    level?: FileBrowserAclLevel;
    error?: boolean;
  }>();
  const [opened, setOpened] = useState<string>();
  const managerKey = useRef<string>(undefined);
  const [generation, setGeneration] = useState(0);
  const [showMessage, toastHolder] = useMessage();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { baseURL, apiKey, accountId, userId, resourceId } =
    requestOptions ?? {};
  // Equal configuration objects must not restart ACL requests or clear a pending
  // confirmation when the host rerenders to change its interface language.
  const context = useMemo(
    () =>
      client
        ? {
            client,
            requestOptions: {
              baseURL,
              apiKey,
              accountId,
              userId,
              resourceId,
              signal,
            },
          }
        : undefined,
    [client, baseURL, apiKey, accountId, userId, resourceId, signal],
  );
  const aclEnabled = Boolean(acl);
  const enabled = aclEnabled && Boolean(client) && isAclTarget(uri);
  const { checkWrite, loadPermission } = useAclPermission({
    context,
    permissionClient,
    resolver: options?.resolvePermission,
    aclEnabled,
    readOnly,
  });
  // Sync the active resource with the permission service on navigation, account
  // changes and explicit refresh, even when the selected URI stays the same.
  // The server owns grants, so rendering cannot derive them. Abort on refresh,
  // scope change or unmount so an older response cannot publish stale access.
  useEffect(() => {
    if (!enabled || !uri) {
      return;
    }
    const controller = new AbortController();
    void loadPermission(uri, controller.signal).then(
      (level) => {
        if (!controller.signal.aborted && !signal?.aborted) {
          setPermission({ key, level });
        }
      },
      () => {
        if (!controller.signal.aborted && !signal?.aborted) {
          setPermission({ key, error: true });
        }
      },
    );
    return () => controller.abort();
  }, [enabled, key, uri, signal, generation, revision, loadPermission]);
  const level = enabled && access?.key === key ? access.level : undefined;
  const text = aclLabels(locale, labels);
  // Pending saves may finish after the host changes its locale or labels.
  const currentText = useRef(text);
  currentText.current = text;
  const { open: openManager, cancel: cancelManager } = useAclManager({
    key,
    revision,
    uri,
    loadPermission,
    onLevel: (current) => {
      setPermission({ key, level: current });
      if (current !== 'manage') {
        rejectManager();
      }
    },
    onError: () => {
      closeManager();
      setPermission({ key, error: true });
    },
  });
  function closeManager() {
    managerKey.current = undefined;
    cancelManager();
    setOpened(undefined);
  }
  function rejectManager() {
    if (managerKey.current !== key) {
      return false;
    }
    closeManager();
    showMessage('warning', { content: currentText.current.permissionChanged });
    return true;
  }
  function permissionDenied() {
    if (!rejectManager()) {
      return;
    }
    setPermission({ key });
    setGeneration((value) => value + 1);
  }
  return {
    checkWrite,
    pending: Boolean(enabled && uri && access?.key !== key),
    hasConfirmedWrite: level === 'write' || level === 'manage',
    canDelete: !enabled || level === 'manage',
    canEdit: !enabled || level === 'write' || level === 'manage',
    titleExtra:
      enabled && access?.key === key && access.error ? (
        <AclPermissionError
          text={text}
          onRetry={() => setGeneration((value) => value + 1)}
        />
      ) : level ? (
        <AclTag
          level={level}
          text={text}
          triggerRef={triggerRef}
          onManage={() => {
            managerKey.current = key;
            setOpened(key);
            void openManager();
          }}
        />
      ) : null,
    drawer: (
      <>
        {toastHolder}
        {enabled && uri && context && level === 'manage' ? (
          <AclModal
            key={key}
            uri={uri}
            open={opened === key}
            labels={text}
            locale={locale}
            triggerRef={triggerRef}
            context={context}
            accountId={identity.accountId}
            userId={identity.userId}
            options={options}
            onClose={closeManager}
            onPermissionDenied={permissionDenied}
            onUpdated={(report) => {
              showMessage('success', { content: currentText.current.saved });
              // Keep the Modal mounted while the manager probe refreshes; a downgrade
              // will remove the panel as soon as the authoritative check returns.
              setGeneration((value) => value + 1);
              void refresh();
              try {
                options?.onChange?.(report);
              } catch {
                // A host notification cannot undo a successful server mutation.
              }
            }}
          />
        ) : null}
      </>
    ),
  };
}
