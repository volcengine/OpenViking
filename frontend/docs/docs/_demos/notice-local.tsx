import { Button } from '@arco-design/web-react';
import { useState } from 'react';
import { useLang } from '@rspress/core/runtime';
import { StackedNotification } from '@openviking/react/modules/console/stacked-notification';
import '@openviking/react/modules/console/stacked-notification/style.css';
export default function NoticeLocal() {
  const [open, toggle] = useState(false);
  const zh = useLang() === 'zh';
  return (
    <>
      <Button onClick={() => toggle(true)}>
        {zh ? '显示通知' : 'Show notice'}
      </Button>
      <StackedNotification
        notices={
          open
            ? [
                {
                  id: 'demo',
                  type: 'info',
                  duration: 0,
                  content: zh ? '已保存' : 'Saved',
                },
              ]
            : []
        }
        onRemove={() => toggle(false)}
      />
    </>
  );
}
