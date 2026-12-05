import { i18next } from '../../i18n/instance.js';
import { Button } from '@arco-design/web-react';
import { useExposure } from '../../shared/analytics/use-exposure.js';

import { useId } from 'react';
import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import EyeIcon from '../../../../icons/svg/agent-connect/eye.svg?react';
import EyeInvisibleIcon from '../../../../icons/svg/agent-connect/eye-invisible.svg?react';
import { useAgentConnectCopy } from './use-agent-connect-copy.js';

export interface CodeBlockControls {
  visibleBlockId: string | null;
  onReveal: (_id: string | null) => void;
  onCopy?: (_text: string) => void;
}

interface CodeBlockProps extends CodeBlockControls {
  display: string;
  copyText: string;
  /** 调用方按密钥占位符确认；原值可能与掩码相同，不能比较文本推断。 */
  hasKey: boolean;
  language?: string;
}

export function AgentConnectCodeBlock({
  display,
  copyText,
  hasKey,
  language,
  visibleBlockId,
  onReveal,
  onCopy,
}: CodeBlockProps) {
  const exposure = useExposure('agent_connect_code_block_copy_show');
  const id = useId();
  const revealed = visibleBlockId === id;
  const blockType = language || 'text';
  const copyLabel = i18next
    .t(
      'copy_{blocktype}',
      i18next.t('copy_{blocktype}', '复制 {blockType}', {
        blockType: '{blockType}',
      }),
    )
    .replace('{blockType}', () => blockType);
  const { status, setRoot, copy } = useAgentConnectCopy(copyText, onCopy);
  const canCopy = !!copyText.trim();
  const revealLabel = revealed
    ? i18next.t('hide_api_key', '隐藏 API Key')
    : i18next.t('show_api_key', '显示 API Key');
  const RevealIcon = revealed ? EyeInvisibleIcon : EyeIcon;
  const ClipboardIcon = status === 'copied' ? CheckIcon : CopyIcon;
  const feedback =
    status === 'failed'
      ? i18next.t('copy_failed__please_try_again', '复制失败，请重试')
      : status === 'copied'
        ? i18next
            .t('{blocktype}_copied', '{blockType} 已复制')
            .replace('{blockType}', () => blockType)
        : '';
  return (
    <div ref={setRoot} className="ov-agent-connect__code-block">
      <div className="ov-agent-connect__code-header">
        <span>{blockType}</span>
        <div className="ov-agent-connect__code-actions">
          {hasKey ? (
            <Button
              size="mini"
              type="text"
              iconOnly
              htmlType="button"
              aria-pressed={revealed}
              aria-label={revealLabel}
              title={revealLabel}
              onClick={() => onReveal(revealed ? null : id)}
            >
              <RevealIcon aria-hidden="true" />
            </Button>
          ) : null}
          <CopyFeedbackPopover
            label={copyLabel}
            feedback={feedback || undefined}
            disabled={!canCopy}
          >
            <Button
              ref={exposure}
              size="mini"
              type="text"
              iconOnly
              htmlType="button"
              className="ov-agent-connect__code-copy"
              disabled={!canCopy}
              aria-busy={status === 'pending'}
              aria-label={copyLabel}
              onClick={() => void copy()}
            >
              <ClipboardIcon aria-hidden="true" />
            </Button>
          </CopyFeedbackPopover>
        </div>
      </div>
      <pre>
        <code>{revealed ? copyText : display}</code>
      </pre>
    </div>
  );
}
