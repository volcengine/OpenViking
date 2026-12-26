import { Button, Dropdown, Menu } from '@arco-design/web-react';
import { useEffect, useRef, useState } from 'react';
import { navigateListKeyboard } from '../../shared/keyboard-list-navigation.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import MoreIcon from '../../../../icons/svg/file-preview/more.svg?react';
import type { FilePreviewAction } from './action-types.js';
import type { FilePreviewLabels } from './types.js';
import { useFilePreviewCommands } from './file-preview-command-state.js';
import { PreviewMenuItem } from './file-preview-menu-item.js';
import {
  focusBoundaryMenuItem,
  getMenuBoundaryDirection,
} from './menu-navigation.js';

const ENABLED_MENUITEM =
  'button[role="menuitem"]:not(:disabled):not([aria-disabled="true"])';

/** The preview owns commands and pending state; Dropdown owns menu interaction. */
export function FilePreviewMenu({
  groups,
  disabled,
  pending,
  text,
  onSelect,
}: {
  groups: readonly (readonly FilePreviewAction[])[];
  disabled: boolean;
  pending: boolean;
  text: Required<FilePreviewLabels>;
  onSelect: (action: FilePreviewAction) => Promise<boolean>;
}) {
  const visibleGroups = groups.filter((group) => group.length > 0);
  const { scope } = useFilePreviewCommands();
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const keepOpenRef = useRef(false);
  const focusOnOpenRef = useRef<'first' | 'last' | false>(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [feedbackAction, setFeedbackAction] = useState<{
    group: number;
    key: string;
  }>();
  if (disabled && open) setOpen(false);
  const isOpen = !disabled && open;
  const focusBoundaryItem = (direction: 'first' | 'last') => {
    if (!focusBoundaryMenuItem(menuRef.current, ENABLED_MENUITEM, direction)) {
      return false;
    }
    focusOnOpenRef.current = false;
    return true;
  };
  useEffect(() => {
    setReady(isOpen);
    if (!isOpen) focusOnOpenRef.current = false;
  }, [isOpen]);
  useEffect(() => {
    if (!isOpen || !focusOnOpenRef.current) return;
    if (!focusBoundaryItem(focusOnOpenRef.current) && ready) {
      focusOnOpenRef.current = false;
    }
  }, [isOpen, ready]);
  useEffect(() => {
    if (!isOpen) return;
    const handleFocusIn = (event: FocusEvent) => {
      if (
        event.target instanceof Node &&
        !menuRef.current?.contains(event.target) &&
        !triggerRef.current?.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('focusin', handleFocusIn);
    return () => document.removeEventListener('focusin', handleFocusIn);
  }, [isOpen]);
  const { copy, status } = useCopyFeedback(scope);
  const select = (action: FilePreviewAction, group: number) => {
    if (pending) return;
    if (!action.copyFeedback) {
      setOpen(false);
      void onSelect(action);
      return;
    }
    keepOpenRef.current = true;
    void copy(() => {
      setFeedbackAction({ group, key: action.key });
      return onSelect(action);
    });
  };
  if (visibleGroups.length === 0) return null;
  const droplist = isOpen ? (
    <div ref={menuRef} data-ready={ready || undefined}>
      <Menu
        role="menu"
        className="ov-file-preview__menu"
        onKeyDown={(event) =>
          navigateListKeyboard(event, menuRef.current, {
            selector: ENABLED_MENUITEM,
            closeOnTab: true,
            onClose: () => {
              setOpen(false);
              if (event.key === 'Escape') triggerRef.current?.focus();
            },
          })
        }
      >
        {visibleGroups.flatMap((group, index) => [
          ...(index > 0
            ? [
                <div
                  key={`sep:${index}`}
                  role="separator"
                  className="ov-file-preview__menu-separator"
                />,
              ]
            : []),
          ...group.map((action) => (
            <PreviewMenuItem
              key={`${index}:${action.key}`}
              itemKey={`${index}:${action.key}`}
              className={['ov-file-preview__menu-item', action.className]
                .filter(Boolean)
                .join(' ')}
              action={action}
              disabled={
                disabled || action.disabled || (!action.copyFeedback && pending)
              }
              busy={pending}
              status={
                feedbackAction?.group === index &&
                feedbackAction.key === action.key
                  ? status
                  : 'idle'
              }
              failureLabel={text.copyFailed}
              execute={() => select(action, index)}
            />
          )),
        ])}
      </Menu>
    </div>
  ) : (
    <div />
  );
  return (
    <Dropdown
      disabled={disabled}
      trigger="click"
      position="br"
      unmountOnExit
      popupVisible={isOpen}
      onVisibleChange={(next) => {
        if (!next && keepOpenRef.current) {
          keepOpenRef.current = false;
          return;
        }
        setOpen(next);
      }}
      droplist={droplist}
      triggerProps={{
        escToClose: true,
        className: 'ov-file-preview__menu-surface',
      }}
    >
      <Button
        ref={triggerRef}
        size="small"
        type="default"
        iconOnly
        className="ov-file-preview__toolbar-button"
        aria-label={text.moreActions}
        aria-haspopup="menu"
        title={text.moreActions}
        disabled={disabled}
        aria-busy={pending}
        aria-expanded={isOpen}
        onKeyDown={(event) => {
          const direction = getMenuBoundaryDirection(event.key);
          if (!direction || disabled) return;
          event.preventDefault();
          if (isOpen) {
            if (ready) {
              focusBoundaryItem(direction);
              focusOnOpenRef.current = false;
            } else if (!focusBoundaryItem(direction)) {
              focusOnOpenRef.current = direction;
            }
            return;
          }
          focusOnOpenRef.current = direction;
          setOpen(true);
        }}
      >
        <MoreIcon width={16} height={16} aria-hidden="true" />
      </Button>
    </Dropdown>
  );
}
