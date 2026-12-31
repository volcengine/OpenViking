import { Button, Tooltip } from '@arco-design/web-react';

import type { ReactNode } from 'react';

export function WikiActionButton({
  icon,
  tooltip,
  onClick,
}: {
  icon: ReactNode;
  tooltip: string;
  onClick?: () => void;
}) {
  const inactive = !onClick;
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
