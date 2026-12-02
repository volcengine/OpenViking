import { useExposure } from '../../shared/analytics/use-exposure.js';
import { Button } from '../../shared/primitives/button/button.js';
import { useId } from 'react';
import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import EyeIcon from '../../../../icons/svg/agent-connect/eye.svg?react';
import EyeInvisibleIcon from '../../../../icons/svg/agent-connect/eye-invisible.svg?react';
import { resolveAgentConnectLabels } from './agent-connect-copy.js';
import type { AgentConnectLocale } from './types.js';
import { useAgentConnectCopy } from './use-agent-connect-copy.js';

export interface CodeBlockControls {
  locale: AgentConnectLocale;
  visibleBlockId: string | null;
  onReveal: (id: string | null) => void;
  onCopy?: (text: string) => void;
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
  locale,
  visibleBlockId,
  onReveal,
  onCopy,
}: CodeBlockProps) {
  const exposure = useExposure('agent_connect_code_block_copy_show');
  const id = useId();
  const revealed = visibleBlockId === id;
  const labels = resolveAgentConnectLabels(locale);
  const blockType = language || 'text';
  const copyLabel = labels.copyBlock(blockType);
  const { status, setRoot, copy } = useAgentConnectCopy(copyText, onCopy);
  const canCopy = !!copyText.trim();
  const revealLabel = revealed ? labels.hideApiKey : labels.showApiKey;
  const RevealIcon = revealed ? EyeInvisibleIcon : EyeIcon;
  const ClipboardIcon = status === 'copied' ? CheckIcon : CopyIcon;
  const feedback =
    status === 'failed'
      ? labels.failed
      : status === 'copied'
        ? labels.blockCopied(blockType)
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
