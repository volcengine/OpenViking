import { getWikiSaveCopy } from './wiki-save-copy.js';
import { IconLoading } from '@arco-design/web-react/icon/index.js';
import { useContext, useEffect } from 'react';
import { NotificationScopeContext } from '../../shared/feedback/notification-context.js';
import { useMessage } from '../../shared/feedback/use-message.js';
import type { Locale } from '../../shared/locale.js';
import type { WikiSaveFeedback } from './use-wiki-save-feedback.js';

export function WikiSaveMessage({
  feedback,
}: {
  feedback?: WikiSaveFeedback;
  locale: Locale;
}) {
  const active = useContext(NotificationScopeContext)?.active;
  const [show, holder] = useMessage();
  const text = getWikiSaveCopy();
  useEffect(() => {
    if (!active || !feedback) {
      return;
    }
    if (feedback.status === 'saving') {
      return show('info', {
        content: text.saving.content,
        duration: 0,
        closable: false,
        icon: <IconLoading spin />,
      });
    }
    return show('success', {
      content: text.success.content,
      duration: 3000,
      closable: true,
    });
  }, [active, feedback, show, text]);
  return holder;
}
