import type { RefObject } from 'react';
import { OV_PATHS } from '../../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import { CreateDirectory } from '../../../components/viking-bot/interaction/create-directory.js';
import { childDirectoryUri } from '../../../components/viking-bot/interaction/directory-state.js';
import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';
import type { Locale } from '../../../shared/locale.js';
import { Button } from '../../../shared/primitives/button/button.js';

export function TargetPickerCreate({
  parentUri,
  locale,
  triggerRef,
  client,
  options,
  onClose,
  onCreated,
}: {
  parentUri: string;
  locale: Locale;
  triggerRef: RefObject<HTMLElement | null>;
  client: OvClient;
  options?: OvRequestOptions;
  onClose: () => void;
  onCreated: (_uri: string) => void;
}) {
  return (
    <CreateDirectory
      parentUri={parentUri}
      labels={resolveInteractionLabels(locale)}
      locale={locale}
      triggerRef={triggerRef}
      operations={{
        createDirectory: async (parent, name, { signal }) => {
          const uri = childDirectoryUri(parent, name);
          const scopedSignal = options?.signal;
          await client.request({
            method: 'POST',
            path: OV_PATHS.fsMkdir,
            body: { uri },
            options: {
              ...options,
              signal: scopedSignal
                ? AbortSignal.any([scopedSignal, signal])
                : signal,
            },
          });
          return uri;
        },
      }}
      onClose={onClose}
      onCreated={onCreated}
    />
  );
}

export function TargetPickerActions({
  label,
  disabled,
  onCreate,
}: {
  label: string;
  disabled: boolean;
  onCreate: () => void;
}) {
  return (
    <div className="ov-viking-bot__target-picker-actions">
      <Button type="outline" disabled={disabled} onClick={onCreate}>
        <span aria-hidden="true">＋</span>
        {label}
      </Button>
    </div>
  );
}
