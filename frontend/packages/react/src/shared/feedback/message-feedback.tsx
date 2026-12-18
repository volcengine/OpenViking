import type { MessageProps } from '@arco-design/web-react';
import { useEffect } from 'react';
import { useMessage } from './use-message.js';

export function MessageFeedback({
  notices,
  onRemove,
}: {
  notices: Array<MessageProps & { id: string; type: 'error' | 'warning' }>;
  onRemove: (id: string) => void;
}) {
  const [show, holder] = useMessage();
  const notice = notices[0];
  useEffect(() => {
    if (notice) {
      let current = true;
      const close = show(notice.type, {
        ...notice,
        closable: true,
        onClose: () => {
          if (current) onRemove(notice.id);
        },
      });
      return () => {
        current = false;
        close?.();
      };
    }
  }, [notice, onRemove, show]);
  return holder;
}
