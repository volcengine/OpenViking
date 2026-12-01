import { useEffect, useRef } from 'react';
import type { Locale } from '../../shared/locale.js';
import { useToast } from '../../shared/primitives/toast/use-toast.js';
import type { FileBrowserApi } from './file-browser-state-types.js';
import type { useFileBrowserAcl } from './use-file-browser-acl.js';

interface RepairRequest {
  scope: string;
  origin?: string;
  target: string;
}

export function useWikiDirectoryRepair({
  browser,
  checkWrite,
  scope,
  locale,
  enabled,
}: {
  browser: FileBrowserApi;
  checkWrite: ReturnType<typeof useFileBrowserAcl>['checkWrite'];
  scope: string;
  locale: Locale;
  enabled: boolean;
}) {
  const pending = useRef<RepairRequest | undefined>(undefined);
  const checking = useRef<AbortController | undefined>(undefined);
  const [toast, toastHolder] = useToast({ locale });
  const selection = browser.currentUri
    ? browser.identifyUri(browser.currentUri)
    : undefined;
  const request = pending.current;
  let takeRepair: (() => boolean) | undefined;
  if (request) {
    if (!enabled || request.scope !== scope) {
      pending.current = undefined;
    } else if (request.target === selection) {
      request.origin = undefined;
      takeRepair = () => {
        if (pending.current !== request) {
          return false;
        }
        pending.current = undefined;
        return true;
      };
    } else if (!selection || selection !== request.origin) {
      pending.current = undefined;
    }
  }

  // useEffect 必要性：权限检查可以在组件卸载或宿主切换选中节点后才返回。
  // 此时取消旧读取，避免从已离开的目录再次导航。
  useEffect(
    () => () => {
      checking.current?.abort();
      checking.current = undefined;
    },
    [scope, selection, enabled],
  );

  const repairFile = async (uri: string) => {
    if (checking.current) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    checking.current = controller;
    const next = { scope, origin: selection, target: browser.identifyUri(uri) };
    try {
      if (!(await browser.confirmNavigation(uri)) || signal.aborted) {
        return;
      }
      const writable = await checkWrite(uri, signal);
      if (signal.aborted) {
        return;
      }
      if (!writable) {
        toast.warning({
          content:
            locale === 'zh-CN'
              ? '没有此文件的编辑权限。'
              : 'You cannot edit this file.',
        });
        return;
      }
      checking.current = undefined;
      pending.current = next;
      await browser.actions.openResource(uri);
    } catch (error) {
      if (pending.current === next) {
        pending.current = undefined;
      }
      if (!signal.aborted) {
        toast.error({
          content: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (checking.current === controller) {
        checking.current = undefined;
      }
    }
  };
  return {
    repairFile: enabled ? (uri: string) => void repairFile(uri) : undefined,
    takeRepair,
    toastHolder,
  };
}
