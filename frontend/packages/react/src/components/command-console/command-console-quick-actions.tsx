import { Tooltip } from '@arco-design/web-react';
import type { pickCommandConsoleCommands } from './command-console-empty.js';

export function CommandConsoleQuickActions({
  commands,
  label,
  disabled,
  onPick,
}: {
  commands: ReturnType<typeof pickCommandConsoleCommands>;
  label: string;
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  return (
    <div
      className="ov-command-console__quick-actions"
      role="group"
      aria-label={label}
    >
      {commands.map((command) => (
        <Tooltip
          trigger={['hover', 'focus']}
          escToClose
          key={command.name}
          content={disabled ? null : command.description}
          position="top"
        >
          <button
            className="ov-command-console__quick-action"
            type="button"
            disabled={disabled}
            onClick={() => onPick(command.value)}
          >
            {command.compactLabel ?? command.name}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
