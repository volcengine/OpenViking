import { Button, Tooltip } from '@arco-design/web-react';

import type { WikiDashboardAction } from './types.js';

export function WikiActionButton({
  icon,
  tooltip,
  disabled,
  onClick,
}: Omit<WikiDashboardAction, 'key'>) {
  const inactive = disabled || !onClick;
  return (
    <Tooltip trigger={['hover', 'focus']} escToClose content={tooltip}>
      <Button
        size="mini"
        type="text"
        iconOnly
        htmlType="button"
        aria-label={tooltip}
        aria-disabled={inactive || undefined}
        icon={icon}
        onClick={inactive ? undefined : onClick}
      />
    </Tooltip>
  );
}
