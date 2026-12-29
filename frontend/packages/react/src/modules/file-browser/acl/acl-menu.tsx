import { Dropdown, Menu, Divider } from '@arco-design/web-react';
import Chevron from '../../../../../icons/svg/scope-switcher/chevron-down.svg?react';
import Check from '../../../../../icons/svg/scope-switcher/check.svg?react';

import type { FileBrowserAclLevel } from '../acl-types.js';
import { LEVELS } from './acl-model.js';
import { levelLabel, type AclText } from './acl-labels.js';

const menuLevels = [...LEVELS].reverse();

export function AclMenu({
  level,
  text,
  name,
  disabled,
  onSelectCurrent,
  onChange,
  onRemove,
}: {
  level: FileBrowserAclLevel;
  text: AclText;
  name: string;
  disabled?: boolean;
  onSelectCurrent?: boolean;
  onChange: (_level: FileBrowserAclLevel) => void;
  onRemove?: () => void;
}) {
  return (
    <Dropdown
      trigger="click"
      position="br"
      disabled={disabled}
      triggerProps={{ className: 'ov-file-browser-acl-menu', escToClose: true }}
      droplist={
        <Menu>
          {menuLevels.map((value) => (
            <Menu.Item
              key={value}
              role="menuitemradio"
              aria-checked={level === value}
              onClick={() => {
                if (value !== level || onSelectCurrent) {
                  onChange(value);
                }
              }}
            >
              <span className="ov-file-browser-acl__check">
                {level === value ? (
                  <Check width={12} height={12} aria-hidden="true" />
                ) : null}
              </span>
              {levelLabel(value, text)}
            </Menu.Item>
          ))}
          {onRemove ? (
            <Divider key="divider" className="ov-preview-menu-divider" />
          ) : null}
          {onRemove ? (
            <Menu.Item
              key="remove"
              className="ov-file-browser-acl__remove"
              onClick={onRemove}
            >
              {text.remove}
            </Menu.Item>
          ) : null}
        </Menu>
      }
    >
      <button
        type="button"
        className="ov-file-browser-acl__level"
        aria-label={`${name}: ${levelLabel(level, text)}`}
        disabled={disabled}
      >
        {levelLabel(level, text)}
        <Chevron aria-hidden="true" width={12} height={12} />
      </button>
    </Dropdown>
  );
}
