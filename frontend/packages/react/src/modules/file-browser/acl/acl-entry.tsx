import { IconUserGroup } from '@arco-design/web-react/icon/index.js';
import SystemUserIcon from '../../../../../icons/svg/dashboards/system-task-user.svg?react';
import type { FileBrowserAclEntry, FileBrowserAclLevel } from '../acl-types.js';
import { levelLabel, type AclText } from './acl-labels.js';
import { AclMenu } from './acl-menu.js';

export const isSystemPrincipal = (principal: string) =>
  principal === 'user:system' || principal === 'user:System';

export function AclAvatar({ principal }: { principal: string }) {
  const [type, id] = principal.split(':');
  const group = type === 'group';
  const system = isSystemPrincipal(principal);
  return (
    <span
      aria-hidden="true"
      className="ov-file-browser-acl__avatar"
      data-group={group || undefined}
      data-system={system || undefined}
    >
      {group ? (
        <IconUserGroup />
      ) : system ? (
        <SystemUserIcon />
      ) : id === 'default' ? (
        'd'
      ) : (
        id?.charAt(0).toUpperCase()
      )}
    </span>
  );
}
export function AclEntry({
  entry,
  administrator,
  currentUser,
  source,
  text,
  disabled,
  removing,
  onChange,
  onRemove,
}: {
  entry: FileBrowserAclEntry;
  source?: string;
  text: AclText;
  disabled: boolean;
  administrator?: boolean;
  currentUser?: boolean;
  removing?: boolean;
  onChange?: (_level: FileBrowserAclLevel) => void;
  onRemove?: () => void;
}) {
  const name =
    entry.principal === 'user:*'
      ? text.allUsers
      : entry.principal.slice(entry.principal.indexOf(':') + 1);
  const system = isSystemPrincipal(entry.principal);
  return (
    <li className="ov-file-browser-acl__entry">
      <AclAvatar principal={entry.principal} />
      <div className="ov-file-browser-acl__identity">
        <div className="ov-file-browser-acl__name-line">
          <span className="ov-file-browser-acl__name" title={name}>
            {name}
          </span>
          {administrator ? (
            <span className="ov-file-browser-acl__badge">
              {text.administratorBadge}
            </span>
          ) : null}
          {currentUser ? (
            <span className="ov-file-browser-acl__badge ov-file-browser-acl__badge--current">
              {text.currentUserBadge}
            </span>
          ) : null}
        </div>
        {system && !removing ? (
          <span className="ov-file-browser-acl__source">
            {text.systemDefaultUser}
          </span>
        ) : source ? (
          <span className="ov-file-browser-acl__source">{source}</span>
        ) : null}
      </div>
      {removing ? (
        <span className="ov-file-browser-acl__removed-level">
          <span>{levelLabel(entry.level, text)}</span>
          <span aria-hidden="true">→</span>
          <span className="ov-file-browser-acl__removed-label">
            {text.remove}
          </span>
        </span>
      ) : onChange ? (
        <AclMenu
          level={entry.level}
          text={text}
          name={entry.principal}
          disabled={disabled}
          onChange={onChange}
          onRemove={onRemove}
        />
      ) : null}
    </li>
  );
}
