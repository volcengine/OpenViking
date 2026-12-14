import { Input, Trigger } from '@arco-design/web-react';
import { SearchIcon } from '../file-browser-icons.js';
import { useCallback, useId, useRef, useState } from 'react';
import type { OvIdentityValue } from '../../../client/types.js';
import type {
  FileBrowserAclContext,
  FileBrowserAclEntry,
  FileBrowserAclLevel,
  FileBrowserAclOptions,
} from '../acl-types.js';
import { AclPrincipalPicker } from './acl-principal-picker.js';
import { filterCandidates } from './acl-principal-model.js';
import type { AclText } from './acl-labels.js';
import { useAclPrincipals } from './use-acl-principals.js';

const allTypes = ['user', 'group'] as const;

function focusAfterLoad(node: HTMLInputElement | null) {
  const modal = node?.closest('.arco-modal');
  // The permission report can load after the focus lock is already active.
  // Move focus only when it is still on the dialog's initial Close button.
  if (
    modal &&
    modal.querySelector('.arco-modal-close-icon button') ===
      node?.ownerDocument.activeElement
  ) {
    node?.focus();
  }
}

export function AclAddPrincipal({
  entries,
  administratorId,
  text,
  disabled,
  context,
  accountId,
  options,
  onAdd,
}: {
  entries: FileBrowserAclEntry[];
  administratorId?: string;
  text: AclText;
  disabled: boolean;
  context: FileBrowserAclContext;
  accountId?: OvIdentityValue;
  options?: FileBrowserAclOptions;
  onAdd: (_entries: FileBrowserAclEntry[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState('');
  const supported = options?.supportedPrincipalTypes ?? allTypes;
  const [preferredType, setType] = useState<'user' | 'group'>('user');
  const type = supported.includes(preferredType)
    ? preferredType
    : (supported[0] ?? 'user');
  const [pending, setPending] = useState<Record<string, FileBrowserAclLevel>>(
    {},
  );
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const attachInput = useCallback((node: HTMLInputElement | null) => {
    input.current = node;
    focusAfterLoad(node);
  }, []);
  const directory = useAclPrincipals({
    open: open && !disabled && supported.length > 0,
    type,
    keyword,
    context,
    accountId,
    options,
  });
  const existing = new Set(entries.map((entry) => entry.principal));
  if (administratorId) {
    existing.add(`user:${administratorId}`);
  }
  const candidates = filterCandidates(
    type,
    keyword,
    directory.items,
    existing,
    text,
  );
  const reset = useCallback(() => {
    setOpen(false);
    setKeyword('');
    setPending({});
  }, []);
  const selected = Object.entries(pending).filter(
    ([principal]) =>
      !existing.has(principal) &&
      supported.some((value) => principal.startsWith(`${value}:`)),
  );
  const close = () => {
    reset();
    input.current?.focus();
  };
  if (!supported.length) {
    return null;
  }
  return (
    <Trigger
      popupVisible={open && !disabled}
      onVisibleChange={(visible) => (visible ? setOpen(true) : reset())}
      position="bl"
      trigger="click"
      clickToClose={false}
      escToClose
      autoAlignPopupWidth
      unmountOnExit
      className="ov-file-browser-acl-picker"
      getPopupContainer={(origin) =>
        origin.closest('.arco-modal-content') ?? origin.ownerDocument.body
      }
      popup={() => (
        <AclPrincipalPicker
          id={`${id}-options`}
          directory={directory}
          supported={supported}
          type={type}
          candidates={candidates}
          pending={pending}
          hasKeyword={Boolean(keyword.trim())}
          canAdd={selected.length > 0}
          text={text}
          onTypeChange={setType}
          onActiveLevelChange={(principal, level) =>
            setPending((previous) => {
              const next = { ...previous };
              if (level) {
                next[principal] = level;
              } else {
                delete next[principal];
              }
              return next;
            })
          }
          onCancel={close}
          onAdd={() => {
            onAdd(selected.map(([principal, level]) => ({ principal, level })));
            close();
          }}
        />
      )}
    >
      <div ref={anchor} className="ov-file-browser-acl__add">
        <Input
          ref={(control) => attachInput(control?.dom ?? null)}
          data-autofocus
          prefix={<SearchIcon />}
          id={id}
          type="search"
          role="combobox"
          aria-label={text.addPrincipal}
          aria-haspopup="dialog"
          value={keyword}
          placeholder={text.addPrincipal}
          disabled={disabled}
          aria-expanded={open && !disabled}
          aria-controls={open ? `${id}-options` : undefined}
          onClick={() => setOpen(true)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'Enter') {
              return;
            }
            event.preventDefault();
            setOpen(true);
          }}
          onChange={(value) => {
            setKeyword(value);
            setOpen(true);
          }}
        />
      </div>
    </Trigger>
  );
}
