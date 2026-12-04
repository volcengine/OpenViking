import { getFeedbackCopy } from './feedback-copy.js';
import { Button } from '@arco-design/web-react';
import type { Locale } from '../../shared/locale.js';

import { VikingBotMessageListLoading } from '../../components/viking-bot/viking-bot-message-list.js';
import type { VikingBotChatResult } from './chat/types.js';

export function renderConversationHistory(
  chat: VikingBotChatResult,
  switching: boolean,
) {
  const copy = getFeedbackCopy();
  if (switching || (chat.status === 'loading' && !chat.messages.length)) {
    return <VikingBotMessageListLoading label={copy.historyLoading} />;
  }
  if (chat.status === 'error' && chat.sessionId && !chat.messages.length) {
    return (
      <div className="ov-console__history-state">
        {copy.historyFailed}
        <Button
          htmlType="button"
          size="small"
          type="text"
          onClick={() => void chat.reload()}
        >
          {copy.retryHistory}
        </Button>
      </div>
    );
  }
}
