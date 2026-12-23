import { Button, Message, Notification } from '@arco-design/web-react';
import { getI18n } from '@openviking/react/i18n';

export default function ToastFeedback() {
  const zh = Boolean(getI18n().language?.startsWith('zh'));
  return (
    <div>
      <p>
        {zh
          ? '手动模拟反馈，不访问后端。'
          : 'simulated feedback, no backend requests.'}
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button
          onClick={() =>
            Message.warning({
              id: 'validation',
              content: zh ? '请选择导出目录' : 'Select a directory to export.',
            })
          }
        >
          {zh ? '前端校验' : 'Client validation'}
        </Button>
        <Button
          onClick={() =>
            Notification.error({
              id: 'export-error',
              title: zh ? '导出文件失败' : 'File export failed',
              content: 'INVALID_ARGUMENT: Export requires a directory URI.',
              duration: 0,
            })
          }
        >
          {zh ? '模拟接口失败' : 'Simulate API failure'}
        </Button>
        <Button
          onClick={() =>
            Message.loading({
              id: 'operation',
              duration: 0,
              content: zh ? '正在检查文件…' : 'Checking files…',
            })
          }
        >
          {zh ? '加载提示' : 'Loading feedback'}
        </Button>
        <Button
          onClick={() =>
            Message.success({
              id: 'operation',
              content: zh ? '文件检查完成' : 'Files checked',
            })
          }
        >
          {zh ? '更新为成功' : 'Update to success'}
        </Button>
        <Button
          onClick={() =>
            Message.error({
              id: 'operation',
              content: zh
                ? '文件格式不受支持，请选择 .ovpack 文件'
                : 'Unsupported format. Select an .ovpack file.',
            })
          }
        >
          {zh ? '更新为失败' : 'Update to failure'}
        </Button>
        <Button
          onClick={() => {
            Message.clear();
            Notification.clear();
          }}
        >
          {zh ? '清空提示' : 'Clear feedback'}
        </Button>
      </div>
    </div>
  );
}
