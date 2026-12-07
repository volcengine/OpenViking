import { Avatar } from '@arco-design/web-react';

import systemUserIcon from '../../../../icons/svg/dashboards/system-task-user.svg';

export interface UserAvatarProps {
  name: string;
  compact?: boolean;
}

export function UserAvatar({ name, compact = false }: UserAvatarProps) {
  const label = name.trim();
  if (!label) {
    return null;
  }

  const isSystem = label === 'system';
  const [first = '', second = ''] = Array.from(label);
  const regularSize = isSystem ? 22 : 24;
  return (
    <Avatar
      aria-hidden="true"
      shape="circle"
      size={compact ? 12 : regularSize}
      className={isSystem ? 'ov-user-avatar--system' : 'ov-user-avatar'}
      data-compact={compact || undefined}
    >
      {isSystem ? (
        <span className="ov-user-avatar__icon">
          <img src={systemUserIcon} alt="" />
        </span>
      ) : (
        <span className="ov-user-avatar__initials">
          {first.toUpperCase() + second}
        </span>
      )}
    </Avatar>
  );
}
