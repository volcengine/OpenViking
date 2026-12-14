import { Avatar } from '@arco-design/web-react';

import systemUserIcon from '../../../../icons/svg/dashboards/system-task-user.svg';

export interface UserAvatarProps {
  /** 取名称前两个字符，空白名称不显示头像。Blank names render nothing. */
  name: string;
  /** 使用紧凑尺寸。Use the compact avatar. */
  compact?: boolean;
}

/**
 * 显示名称缩写，空白名称不占位。
 * Shows initials for a non-empty name.
 *
 * @example
 * ```tsx
 * import { UserAvatar } from '@openviking/react/components/user-avatar'
 * import '@openviking/react/components/user-avatar/style.css'
 *
 * function Demo() {
 *   return <UserAvatar name="Ada" />
 * }
 * ```
 */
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
