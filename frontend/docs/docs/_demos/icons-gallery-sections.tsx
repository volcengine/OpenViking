import { Button, Tooltip } from '@arco-design/web-react';
import {
  CheckIcon,
  LibraryIcon,
  VikingBotIcon,
  getFileTypeColor,
  getFileTypeIcon,
} from '@openviking/react/icons';
import type { ReactNode } from 'react';
import {
  LIBRARY_SWATCH_SAMPLES,
  type NamedIconEntry,
  type VikingBotIconEntry,
} from './icons-catalog-data';
import type { FileTypeIconEntry } from './icons-file-type-data';

export type CopyMode = 'jsx' | 'import';

interface IconCardProps {
  id: string;
  label: string;
  sublabel?: string;
  tooltip: string;
  copied: boolean;
  glyph: ReactNode;
  onCopy: () => void;
}

function IconCard({
  label,
  sublabel,
  tooltip,
  copied,
  glyph,
  onCopy,
}: IconCardProps) {
  return (
    <Tooltip content={tooltip}>
      <Button
        type="text"
        className={`ov-icon-card${copied ? ' ov-icon-card--copied' : ''}`}
        onClick={onCopy}
      >
        {copied ? (
          <span className="ov-icon-card__badge" aria-hidden="true">
            <CheckIcon width={12} height={12} />
          </span>
        ) : null}
        <span className="ov-icon-card__glyph">{glyph}</span>
        <span className="ov-icon-card__name">{label}</span>
        {sublabel ? (
          <span className="ov-icon-card__sub">{sublabel}</span>
        ) : null}
      </Button>
    </Tooltip>
  );
}

export function NamedIconGrid({
  items,
  size,
  copyMode,
  copiedId,
  zh,
  onCopy,
}: {
  items: readonly NamedIconEntry[];
  size: number;
  copyMode: CopyMode;
  copiedId: string;
  zh: boolean;
  onCopy: (id: string, snippet: string) => void;
}) {
  return (
    <div className="ov-icons-gallery__grid">
      {items.map((item) => {
        const snippet =
          copyMode === 'import'
            ? `import { ${item.name} } from '@openviking/react/icons';`
            : item.isLibrarySwatch
              ? '<LibraryIcon name="Notes" />'
              : `<${item.name} />`;
        const colorNote = item.fixedColor
          ? zh
            ? '固定配色'
            : 'Fixed color'
          : zh
            ? '跟随 color'
            : 'Follows color';
        const tooltip = `${zh ? '点击复制：' : 'Click to copy: '}${snippet}`;
        const glyph = item.isLibrarySwatch ? (
          <span className="ov-icon-card__swatches">
            {LIBRARY_SWATCH_SAMPLES.map((sample) => (
              <LibraryIcon key={sample} name={sample} />
            ))}
          </span>
        ) : item.Icon ? (
          <item.Icon width={size} height={size} />
        ) : null;
        return (
          <IconCard
            key={item.id}
            id={item.id}
            label={item.name}
            sublabel={`${item.defaultSize}px · ${colorNote}`}
            tooltip={tooltip}
            copied={copiedId === item.id}
            glyph={glyph}
            onCopy={() => onCopy(item.id, snippet)}
          />
        );
      })}
    </div>
  );
}

export function VikingBotIconGrid({
  items,
  size,
  copyMode,
  copiedId,
  zh,
  onCopy,
}: {
  items: readonly VikingBotIconEntry[];
  size: number;
  copyMode: CopyMode;
  copiedId: string;
  zh: boolean;
  onCopy: (id: string, snippet: string) => void;
}) {
  return (
    <div className="ov-icons-gallery__grid">
      {items.map((item) => {
        const snippet =
          copyMode === 'import'
            ? "import { VikingBotIcon } from '@openviking/react/icons';"
            : `<VikingBotIcon name="${item.name}" />`;
        return (
          <IconCard
            key={item.id}
            id={item.id}
            label={item.name}
            sublabel="VikingBotIcon"
            tooltip={`${zh ? '点击复制：' : 'Click to copy: '}${snippet}`}
            copied={copiedId === item.id}
            glyph={
              <VikingBotIcon name={item.name} width={size} height={size} />
            }
            onCopy={() => onCopy(item.id, snippet)}
          />
        );
      })}
    </div>
  );
}

export function FileTypeIconSection({
  items,
  size,
  scheme,
  copyMode,
  copiedId,
  zh,
  onCopy,
}: {
  items: readonly FileTypeIconEntry[];
  size: number;
  scheme: 'light' | 'dark';
  copyMode: CopyMode;
  copiedId: string;
  zh: boolean;
  onCopy: (id: string, snippet: string) => void;
}) {
  return (
    <div className="ov-icons-gallery__grid">
      {items.map((item) => {
        const Icon = getFileTypeIcon(item.sample);
        const color = getFileTypeColor(item.key, scheme);
        const snippet =
          copyMode === 'import'
            ? "import { getFileTypeIcon } from '@openviking/react/icons';"
            : `getFileTypeIcon('${item.sample}')`;
        return (
          <IconCard
            key={item.id}
            id={item.id}
            label={item.key}
            sublabel={item.sample}
            tooltip={`${zh ? '点击复制：' : 'Click to copy: '}${snippet}`}
            copied={copiedId === item.id}
            glyph={
              <Icon
                aria-hidden="true"
                width={size}
                height={size}
                style={{ color }}
              />
            }
            onCopy={() => onCopy(item.id, snippet)}
          />
        );
      })}
    </div>
  );
}
