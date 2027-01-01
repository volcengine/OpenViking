import type {
  VikingBotDraft,
  VikingBotMessagePart,
} from '../../../components/viking-bot/model.js';
import { buildVikingBotMessage } from './viking-bot-message.js';

export function draftParts(draft: VikingBotDraft): VikingBotMessagePart[] {
  // Keep the complete model prompt in the timeline. The chat hook supplies the
  // user's query separately for display without changing references or storage.
  const withReferences = Boolean(draft.references?.length);
  const text = buildVikingBotMessage(draft.text, draft.references);
  const prompt: VikingBotMessagePart = {
    type: 'text',
    text,
    format: withReferences ? 'markdown' : 'plain',
  };
  return [
    ...(text ? [prompt] : []),
    ...draft.attachments.map((attachment): VikingBotMessagePart =>
      attachment.mimeType?.startsWith('image/') && attachment.previewUrl
        ? {
            type: 'image',
            src: attachment.previewUrl,
            alt: attachment.name,
          }
        : {
            type: 'attachment',
            name: attachment.name,
            mimeType: attachment.mimeType,
            previewUrl: attachment.previewUrl,
          },
    ),
  ];
}
