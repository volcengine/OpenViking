import { Popover } from '@arco-design/web-react';
import { IconCheck } from '@arco-design/web-react/icon/index.js';
import { useEffect, useRef, useState } from 'react';
import { SEARCH_MODES } from './search-types.js';
import type { SearchMode } from './search-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

/** The caller owns the current mode, labels and retrieval behavior. */
export function FileBrowserSearchModeMenu({
  value,
  text,
  onSelect,
}: {
  value: SearchMode;
  text: ResolvedLabels;
  onSelect: (mode: SearchMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const label = text.searchCurrentModeLabel(value);
  useEffect(() => {
    if (!open) return;
    const selected =
      listRef.current?.querySelector<HTMLButtonElement>(
        '[aria-selected="true"]',
      ) ?? listRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
    selected?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };
  return (
    <Popover
      trigger="click"
      position="bl"
      unmountOnExit
      popupVisible={open}
      onVisibleChange={setOpen}
      className="ov-file-browser-search__menu"
      getPopupContainer={(node) =>
        node.closest<HTMLElement>('.arco-modal, .ov-file-browser-search') ??
        node.parentElement ??
        document.body
      }
      triggerProps={{ escToClose: true }}
      content={
        open ? (
          <div
            ref={listRef}
            role="listbox"
            tabIndex={-1}
            className="ov-file-browser-search__menu-list"
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                close();
                return;
              }
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              const options = [
                ...(listRef.current?.querySelectorAll<HTMLButtonElement>(
                  '[role="option"]',
                ) ?? []),
              ];
              if (!options.length) return;
              event.preventDefault();
              const current = options.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              const step = event.key === 'ArrowDown' ? 1 : -1;
              const next =
                current < 0
                  ? 0
                  : (current + step + options.length) % options.length;
              options[next]?.focus();
            }}
          >
            {SEARCH_MODES.map((mode) => {
              const selected = mode === value;
              return (
                <button
                  key={mode}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="ov-file-browser-search__menu-item"
                  onClick={() => {
                    onSelect(mode);
                    close();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelect(mode);
                      close();
                    }
                  }}
                >
                  <span className="ov-file-browser-search__menu-text">
                    <span className="ov-file-browser-search__menu-name">
                      {mode}
                    </span>
                    <span className="ov-file-browser-search__menu-hint">
                      {text.searchModeHints[mode]}
                    </span>
                  </span>
                  {selected ? (
                    <IconCheck
                      className="ov-file-browser-search__menu-check"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <span />
        )
      }
    >
      <button
        ref={triggerRef}
        type="button"
        className="ov-file-browser-search__switch"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {label}
      </button>
    </Popover>
  );
}
