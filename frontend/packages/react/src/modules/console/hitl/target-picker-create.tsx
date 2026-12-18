import { Button } from '@arco-design/web-react';
import type { RefObject } from 'react';
import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import { CreateDirectory } from '../../../components/viking-bot/interaction/create-directory.js';
import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';

import { createTargetSubdirectory } from './target-directory-creation.js';
import { hitlLabels } from './locales.js';

export function TargetPickerCreate({
  parentUri,
  triggerRef,
  client,
  options,
  onClose,
  onCreated,
}: {
  parentUri: string;
  triggerRef: RefObject<HTMLElement | null>;
  client: OvClient;
  options?: OvRequestOptions;
  onClose: () => void;
  onCreated: (_uri: string) => void;
}) {
  return (
    <CreateDirectory
      parentUri={parentUri}
      labels={resolveInteractionLabels()}

      triggerRef={triggerRef}
      operations={{
        createDirectory: (parent, name, { signal }) =>
          createTargetSubdirectory({
            client,
            options,
            parentUri: parent,
            name,
            signal,
            messages: {
              conflict: hitlLabels().createDirectoryExists,
              failure: hitlLabels().createDirectoryFailed,
            },
          }),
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
