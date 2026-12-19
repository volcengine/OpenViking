import type { AclText } from './acl-labels.js';

export function AclPrincipalTabs({
  supported,
  type,
  text,
  onChange,
}: {
  supported: readonly ('user' | 'group')[];
  type: 'user' | 'group';
  text: AclText;
  onChange: (_type: 'user' | 'group') => void;
}) {
  return (
    <div
      className="ov-file-browser-acl__types"
      role="group"
      aria-label={text.addPrincipal}
    >
      {supported.map((value) => (
        <button
          key={value}
          className="ov-file-browser-acl__type"
          type="button"
          aria-pressed={type === value}
          onClick={() => onChange(value)}
        >
          {value === 'user' ? text.users : text.groups}
        </button>
      ))}
    </div>
  );
}
