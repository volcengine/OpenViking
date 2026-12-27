import { Button, Notification } from '@arco-design/web-react';
import { useState } from 'react';
import { getI18n } from '@openviking/react/i18n';
import { IconLoading } from '@arco-design/web-react/icon';

export default function NotificationTasks() {
  const zh = Boolean(getI18n().language?.startsWith('zh'));
  const [opened, setOpened] = useState('');
  const content = (
    <>
      <div>viking://resources/example</div>
      <div>
        {zh
          ? '模拟任务状态，可继续操作。'
          : 'Simulated task status. You can keep working.'}
      </div>
    </>
  );
  const btn = (
    <Button
      type="primary"
      onClick={() =>
        setOpened(
          zh ? '已打开任务详情（模拟）' : 'Task details opened (simulated)',
        )
      }
    >
      {zh ? '任务管理' : 'Task management'}
    </Button>
  );
  const running = () =>
    Notification.info({
      icon: <IconLoading spin />,
      id: 'compile-demo',
      title: zh ? '上下文编译执行中' : 'Compiling context',
      content,
      duration: 0,
      btn,
    });
  const complete = () =>
    Notification.success({
      id: 'compile-demo',
      title: zh ? '上下文编译已完成' : 'Context compiled',
      content,
      duration: 0,
      btn,
    });
  const fail = () =>
    Notification.error({
      id: 'compile-demo',
      title: zh ? '上下文编译失败' : 'Context compilation failed',
      content: zh
        ? '示例错误：服务暂时不可用。'
        : 'Example error: service temporarily unavailable.',
      duration: 0,
      btn,
    });
  return (
    <div>
      <p>
        {zh
          ? '手动模拟状态更新，不访问后端；关闭通知不取消任务。'
          : 'manually simulated updates, no backend calls. Dismissal does not cancel tasks.'}
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button onClick={running}>
          {zh ? '模拟运行中' : 'Simulate running'}
        </Button>
        <Button onClick={complete}>
          {zh ? '模拟完成' : 'Simulate completion'}
        </Button>
        <Button onClick={fail}>{zh ? '模拟失败' : 'Simulate failure'}</Button>
        <Button
          onClick={() =>
            Notification.info({
              icon: <IconLoading spin />,
              title: zh ? '另一个任务' : 'Another task',
              content,
              duration: 0,
              btn,
            })
          }
        >
          {zh ? '新增并发任务' : 'Add concurrent task'}
        </Button>
        <Button
          onClick={() =>
            Notification.normal({
              content: zh ? '三秒后关闭' : 'Closes after three seconds',
            })
          }
        >
          {zh ? '自动关闭' : 'Auto dismiss'}
        </Button>
        <Button onClick={Notification.clear}>
          {zh ? '清空通知' : 'Clear notices'}
        </Button>
      </div>
      <p role="status">{opened}</p>
    </div>
  );
}
