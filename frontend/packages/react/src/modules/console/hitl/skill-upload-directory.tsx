import { useId } from 'react';
import { FolderIcon } from '../../../icons/index.js';
import {
  Select,
  SelectOption,
} from '../../../shared/primitives/select/index.js';

export function SkillUploadDirectory({
  label,
  directories,
  destination,
  disabled,
  onChange,
}: {
  label: string;
  directories: readonly string[];
  destination: string;
  disabled: boolean;
  onChange: (_value: string) => void;
}) {
  const labelId = useId();
  return (
    <div className="ov-viking-bot__compile-skill-upload-field">
      <span id={labelId}>{label}</span>
      <Select
        aria-labelledby={labelId}
        disabled={disabled}
        value={[destination]}
        onChange={(values) => onChange(values[0] ?? destination)}
        renderValue={() => (
          <span className="ov-viking-bot__compile-skill-directory">
            <FolderIcon aria-hidden="true" />
            <span title={destination}>{destination}</span>
          </span>
        )}
      >
        {directories.map((uri) => (
          <SelectOption key={uri} value={uri}>
            {uri}
          </SelectOption>
        ))}
      </Select>
    </div>
  );
}
