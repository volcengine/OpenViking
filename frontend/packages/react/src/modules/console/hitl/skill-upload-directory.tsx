import { Tooltip } from '../../../shared/primitives/tooltip/index.js';
import {
  Select,
  SelectOption,
} from '../../../shared/primitives/select/index.js';
import { MiddleEllipsisPath } from '../../../components/middle-ellipsis-path/index.js';
import { useId } from 'react';
import { FolderIcon } from '../../../icons/index.js';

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
      <Select<string>
        valueTooltip={destination}
        aria-labelledby={labelId}
        disabled={disabled}
        value={[destination]}
        onChange={([uri]) => {
          if (uri !== undefined) onChange(uri);
        }}
        renderValue={() => (
          <span className="ov-viking-bot__compile-skill-directory">
            <FolderIcon aria-hidden="true" />
            <MiddleEllipsisPath text={destination} tooltipDisabled />
          </span>
        )}
      >
        {directories.map((uri) => (
          <Tooltip
            key={uri}
            content={uri}
            placement="right"
            delay={0}
            shouldOpen={(node) =>
              Boolean(node.querySelector('[data-truncated="true"]'))
            }
          >
            <SelectOption label={uri} value={uri} aria-label={uri}>
              <MiddleEllipsisPath text={uri} tooltipDisabled />
            </SelectOption>
          </Tooltip>
        ))}
      </Select>
    </div>
  );
}
