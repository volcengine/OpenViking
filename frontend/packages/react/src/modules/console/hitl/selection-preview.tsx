import { Popover } from '@arco-design/web-react';

export function SelectionPreview({
  uris,
  children,
  disabled,
}: {
  children: React.ReactNode;
  disabled?: boolean;
  uris: readonly string[];
}) {
  return (
    <Popover
      escToClose
      position="top"
      trigger="hover"
      triggerProps={{ mouseEnterDelay: 120, mouseLeaveToClose: true }}
      disabled={disabled}
      className="ov-viking-bot__selection-popover"
      content={
        <ul>
          {uris.map((uri) => (
            <li key={uri}>{uri}</li>
          ))}
        </ul>
      }
    >
      {children}
    </Popover>
  );
}
