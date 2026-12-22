import { Popover, Tooltip } from '@arco-design/web-react';
import { IconDown } from '@arco-design/web-react/icon/index.js';
import { MiddleEllipsisPath } from '../../../components/middle-ellipsis-path/index.js';
import { useEffect, useId, useRef, useState } from 'react';
import { FolderIcon } from '../../../icons/index.js';
import { navigateListKeyboard } from '../../../shared/keyboard-list-navigation.js';

function isPathClipped(node: HTMLElement | null) {
  const full = node?.querySelector<HTMLElement>(
    '.ov-middle-ellipsis-path__full',
  );
  return Boolean(full && full.scrollWidth > full.clientWidth);
}

export function SkillUploadDirectory({
  label,
  directories,
  destination,
  disabled,
  onChange,
}: {
  label: string;
  directories: readonly string[];
  destination: string;
  disabled: boolean;
  onChange: (_value: string) => void;
}) {
  const labelId = useId();
  const descId = useId();
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const [tipOpen, setTipOpen] = useState(false);
  const [tipReady, setTipReady] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  if (disabled && open) setOpen(false);
  if ((disabled || open) && tipOpen) setTipOpen(false);
  const visible = !disabled && open;
  const tipVisible = !disabled && !open && tipOpen;
  useEffect(() => {
    setReady(visible);
  }, [visible]);
  useEffect(() => {
    setTipReady(tipVisible);
  }, [tipVisible]);
  useEffect(() => {
    if (!visible) return;
    const selected =
      listRef.current?.querySelector<HTMLButtonElement>(
        '[aria-selected="true"]',
      ) ?? listRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
    selected?.focus();
  }, [visible, ready]);
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  return (
    <div className="ov-viking-bot__compile-skill-upload-field">
      <span id={labelId}>{label}</span>
      <span id={descId} hidden>
        {destination}
      </span>
      <Popover
        trigger="click"
        position="bl"
        unmountOnExit
        disabled={disabled}
        popupVisible={visible}
        onVisibleChange={(next) => {
          if (!disabled) setOpen(next);
        }}
        getPopupContainer={(node) =>
          node.closest<HTMLElement>('.ov-dialog-content, .arco-modal') ??
          node.parentElement ??
          document.body
        }
        className="ov-viking-bot__compile-skill-directory-popover"
        content={
          visible ? (
            <div
              ref={listRef}
              role="listbox"
              tabIndex={-1}
              data-ready={ready || undefined}
              className="arco-select-popup-inner"
              onKeyDown={(event) =>
                navigateListKeyboard(event, listRef.current, {
                  selector: '[role="option"]',
                  onClose: close,
                })
              }
            >
              {directories.map((uri) => (
                <button
                  key={uri}
                  type="button"
                  role="option"
                  aria-label={uri}
                  aria-selected={uri === destination}
                  className="arco-select-option"
                  onClick={() => {
                    onChange(uri);
                    close();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onChange(uri);
                      close();
                    }
                  }}
                >
                  <MiddleEllipsisPath
                    text={uri}
                    tooltip={{ position: 'right' }}
                  />
                </button>
              ))}
            </div>
          ) : (
            <span />
          )
        }
      >
        <span>
          <Tooltip
            trigger={['hover', 'focus']}
            popupVisible={tipVisible}
            onVisibleChange={(next) => {
              setTipOpen(next && isPathClipped(triggerRef.current));
            }}
            triggerProps={{ mouseEnterDelay: 0, clickToClose: false }}
            escToClose
            content={
              tipVisible ? (
                <span data-ready={tipReady || undefined}>{destination}</span>
              ) : (
                <span />
              )
            }
          >
            <button
              ref={triggerRef}
              type="button"
              role="combobox"
              aria-labelledby={labelId}
              aria-describedby={descId}
              aria-haspopup="listbox"
              aria-expanded={visible}
              aria-controls={undefined}
              disabled={disabled}
              className="arco-select arco-select-single arco-select-size-default ov-viking-bot__compile-skill-select"
              onFocus={() => {
                if (isPathClipped(triggerRef.current)) setTipOpen(true);
              }}
              onBlur={() => setTipOpen(false)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && tipVisible) {
                  event.preventDefault();
                  event.stopPropagation();
                  setTipOpen(false);
                  return;
                }
                if (event.key === 'ArrowDown' || event.key === 'Enter') {
                  event.preventDefault();
                  setTipOpen(false);
                  setOpen(true);
                }
              }}
            >
              <span className="ov-viking-bot__compile-skill-directory">
                <FolderIcon aria-hidden="true" />
                <MiddleEllipsisPath text={destination} tooltip={false} />
              </span>
              <IconDown className="arco-select-arrow-icon" aria-hidden="true" />
            </button>
          </Tooltip>
        </span>
      </Popover>
    </div>
  );
}
