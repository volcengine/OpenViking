import { i18next } from '../../../i18n/instance.js';
import { localizedCopy } from '../../../shared/localized-copy.js';

export const getBuiltInLabels = localizedCopy(() => ({
  BOT_INVALID_EVENT: i18next.t(
    'console_chat_bot_invalid_event',
    'VikingBot 返回了无效的流事件',
  ),
  BOT_INPUT_REJECTED: i18next.t(
    'console_chat_bot_input_rejected',
    'VikingBot 未接受追加输入，可重试',
  ),
  BOT_STREAM_TRUNCATED: i18next.t(
    'console_chat_bot_stream_truncated',
    'VikingBot 流连接在完成前断开',
  ),
  BOT_INVALID_ATTACHMENT: i18next.t(
    'console_chat_bot_invalid_attachment',
    '请将图片上传为 HTTPS 或 data 地址后再发送给原生 VikingBot',
  ),
}));
