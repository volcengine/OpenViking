import { Button } from '@arco-design/web-react';
import { useLang } from '@rspress/core/runtime';
import { useState } from 'react';

import {
  ArrowRightIcon,
  AudioIcon,
  LibraryIcon,
  PdfIcon,
  PptIcon,
  SpaceIcon,
  UserIcon,
  VideoIcon,
  WordIcon,
} from '@openviking/react/icons';

const icons = [
  { name: 'ArrowRightIcon', Icon: ArrowRightIcon },
  { name: 'AudioIcon', Icon: AudioIcon },
  { name: 'PdfIcon', Icon: PdfIcon },
  { name: 'PptIcon', Icon: PptIcon },
  { name: 'VideoIcon', Icon: VideoIcon },
  { name: 'WordIcon', Icon: WordIcon },
];
const scopeIcons = [
  { name: 'LibraryIcon', Icon: () => <LibraryIcon name="research" /> },
  { name: 'SpaceIcon', Icon: SpaceIcon },
  { name: 'UserIcon', Icon: UserIcon },
];
const sizes = [16, 24, 32];

export default function IconsExample() {
  const zh = useLang() === 'zh';
  const [size, setSize] = useState(16);

  return (
    <div className="ov-demo-stack">
      <div
        className="ov-demo-row"
        role="group"
        aria-label={zh ? '图标尺寸' : 'Icon size'}
      >
        {sizes.map((value) => (
          <Button
            key={value}
            size="small"
            type={size === value ? 'primary' : 'default'}
            aria-pressed={size === value}
            onClick={() => setSize(value)}
          >
            {value}px
          </Button>
        ))}
      </div>
      <div className="ov-demo-icon-grid">
        {icons.map(({ name, Icon }) => (
          <span key={name}>
            <Icon width={size} height={size} />
            <code>{name}</code>
          </span>
        ))}
      </div>
      <div className="ov-demo-icon-grid">
        {scopeIcons.map(({ name, Icon }) => (
          <span key={name}>
            <Icon />
            <code>{name}</code>
          </span>
        ))}
      </div>
      <p className="ov-demo-row">
        <PdfIcon width={24} height={24} aria-label="PDF" />
        <span>
          {zh
            ? '独立图标的无障碍名称为 PDF'
            : 'Standalone icon with the accessible name PDF'}
        </span>
      </p>
    </div>
  );
}
