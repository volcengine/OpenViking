import { createChatId } from './chat-id.js';
import type {
  VikingBotDraft,
  VikingBotMessage,
} from '../../../components/viking-bot/model.js';
import { createChatAccumulator } from './aggregate.js';
import { draftParts } from './draft-parts.js';
import type { VikingBotChatEvent, VikingBotChatState } from './types.js';

export type AppendInput = (
  draft: VikingBotDraft,
  accepted: Promise<boolean>,
) => Promise<boolean>;
const userMessage = (draft: VikingBotDraft): VikingBotMessage => ({
  id: createChatId(),
  turnId: createChatId(),
  role: 'user',
  createdAt: new Date().toISOString(),
  parts: draftParts(draft),
});

/** Accepted input appears after the active segment; the next iteration consumes it. */
export function createChatTimeline(
  base: readonly VikingBotMessage[],
  draft: VikingBotDraft,
  current: () => boolean,
  update: (patch: Partial<VikingBotChatState>) => void,
) {
  const first = userMessage(draft);
  const messages = [...base, first];
  let pending: VikingBotMessage[] = [];
  let turnId = first.turnId!;
  let sourceEventId: string | undefined;
  let accumulator = createChatAccumulator(turnId);
  let decisions = Promise.resolve();
  const publish = () =>
    update({
      messages: [...messages, ...pending],
      streaming: {
        ...accumulator.snapshot(),
        insertIndex: messages.length,
        ...(sourceEventId && { sourceEventId }),
      },
    });
  const commit = (interrupted = false) => {
    const parts = accumulator.finish();
    if (parts.length) {
      messages.push({
        id: createChatId(),
        turnId,
        role: 'assistant',
        ...(sourceEventId && { sourceEventId }),
        ...(interrupted && { interrupted: true }),
        createdAt: new Date().toISOString(),
        parts,
      });
    }
    messages.push(...pending);
    turnId = pending.at(-1)?.turnId ?? turnId;
    pending = [];
    accumulator = createChatAccumulator(turnId);
    sourceEventId = undefined;
  };
  return {
    publish,
    append: (input: VikingBotDraft, accepted: Promise<boolean>) => {
      const message = userMessage(input);
      const applied = decisions.then(async () => {
        if (!(await accepted) || !current()) {
          return false;
        }
        pending.push(message);
        publish();
        return true;
      });
      decisions = applied.then(() => undefined);
      return applied;
    },
    apply: async (event: VikingBotChatEvent) => {
      await decisions;
      if (!current()) {
        return;
      }
      if (event.type === 'iteration' && pending.length) {
        commit();
      }
      sourceEventId ??= event.sourceEventId;
      accumulator.apply(event);
      publish();
    },
    finish: async ({
      persistPartial = true,
      interrupted = false,
    }: { persistPartial?: boolean; interrupted?: boolean } = {}) => {
      await decisions;
      const completed = [...messages, ...pending];
      commit(interrupted);
      return {
        messages: [...messages],
        added: (persistPartial ? messages : completed).slice(base.length),
      };
    },
  };
}
