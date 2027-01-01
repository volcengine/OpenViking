import { Button } from '@arco-design/web-react';

export function AclRestoreButton({
  disabled,
  restore,
  label,
}: {
  disabled: boolean;
  restore: () => void;
  label: string;
}) {
  return (
    <Button
      className="ov-file-browser-acl__restore"
      size="mini"
      type="text"
      disabled={disabled}
      onClick={restore}
    >
      {label}
    </Button>
  );
}
