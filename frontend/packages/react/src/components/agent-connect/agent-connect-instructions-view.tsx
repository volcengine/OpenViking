import { i18next } from '../../i18n/instance.js';
import { Button } from '@arco-design/web-react';
import { useExposure } from '../../shared/analytics/use-exposure.js';

import { useState } from 'react';

import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { AgentConnectMarkdown } from './agent-connect-markdown.js';
import type { getAgentConnectInstructions } from './agent-connect-instructions.js';
import { AgentConnectCodeBlock } from './agent-connect-code-block.js';
import { useAgentConnectCopy } from './use-agent-connect-copy.js';

interface InstructionsViewProps {
  instructions: ReturnType<typeof getAgentConnectInstructions>;
  apiKey: string;
  agreementUrl?: string;
  onCopy?: (_text: string) => void;
}

/** 由父视图的 key 隔离指南及凭据的复制生命周期。 */
export function AgentConnectInstructionsView({
  instructions,
  apiKey,
  agreementUrl,
  onCopy,
}: InstructionsViewProps) {
  const [visibleBlockId, onReveal] = useState<string | null>(null);
  const exposure = useExposure('agent_connect_instructions_copy_show');
  const { status, setRoot, copy } = useAgentConnectCopy(
    instructions.copy,
    onCopy,
    'instructions',
  );
  const controls = { visibleBlockId, onReveal, onCopy };
  const { command } = instructions;
  const commandOffset = command
    ? instructions.display.indexOf(command.display)
    : -1;
  const message =
    status === 'copied'
      ? i18next.t('copied', '已复制')
      : status === 'failed'
        ? i18next.t('copy_failed__please_try_again', '复制失败，请重试')
        : '';
  const copyLabel = i18next.t(
    'copy_complete_instructions_with_one_click',
    '一键复制完整指令',
  );

  return (
    <div ref={setRoot} className="ov-agent-connect__instructions">
      <div className="ov-agent-connect__instructions-header">
        <h4 className="ov-agent-connect__instructions-title">
          {i18next.t(
            'send_complete_instructions_to_the_agent',
            '将完整指令发送给 Agent',
          )}
        </h4>
        <Button
          ref={exposure}
          type="primary"
          className="ov-agent-connect__copy ov-inline-button"
          htmlType="button"
          disabled={!instructions.copy.trim()}
          aria-disabled={status === 'pending'}
          aria-busy={status === 'pending'}
          aria-label={copyLabel}
          onClick={() => void copy()}
          icon={
            status === 'copied' ? (
              <CheckIcon aria-hidden="true" />
            ) : (
              <CopyIcon aria-hidden="true" />
            )
          }
        >
          <span role="status">{message || copyLabel}</span>
        </Button>
      </div>
      <div className="ov-agent-connect__body">
        {command ? (
          <>
            {instructions.display.slice(0, commandOffset)}
            <AgentConnectCodeBlock
              {...controls}
              language="bash"
              display={command.display}
              copyText={command.copy}
              hasKey
            />
            {instructions.display.slice(commandOffset + command.display.length)}
          </>
        ) : (
          <AgentConnectMarkdown
            {...controls}
            text={instructions.markdown}
            keyToken={instructions.keyToken}
            apiKey={apiKey}
          />
        )}
      </div>
      <p className="ov-agent-connect__footer">
        {i18next.t(
          'after_connecting__the_agent_can_read_that_you_are_in_openviking__the_content_tha',
          '接入后 Agent 能读到你在 OpenViking\n        里能看到的内容，若接入境外服务数据有可能传到境外。',
        )}
        {agreementUrl ? (
          <>
            {i18next.t('for_details__see', '详见')}
            <a
              className="ov-agent-connect__agreement"
              href={agreementUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {i18next.t('_user_agreement_', '《用户协议》')}
            </a>
          </>
        ) : null}
      </p>
    </div>
  );
}
