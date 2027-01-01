import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import type { VikingBotInteractionAnswer } from '../../../components/viking-bot/interaction/types.js';

import type { HitlGroup } from './types.js';
import { object, parse } from './json.js';

export interface CompileContext {
  output?: string;
  name?: string;
  skill?: string;
  sources?: string[];
  prompt?: string;
}

export function skillOutput(uri: string) {
  if (/(?:^|\/)daily-report(?:\/SKILL\.md)?\/?$/.test(uri)) return 'markdown';
  if (/(?:^|\/)llm-wiki(?:\/SKILL\.md)?\/?$/.test(uri)) return 'wiki';
}

/** Only replay clarification replies belonging to the current user request. */
export function previousCompileContext(
  messages: readonly VikingBotMessage[],
  currentGroupId?: string,
) {
  const context: CompileContext = {};
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue;
    const text = message.parts.find((part) => part.type === 'text');
    if (text?.type !== 'text') continue;
    const response = object(parse(text.text));
    if (
      response?.type !== 'request_user_input_response' ||
      response.schema_version !== '1.0' ||
      !Array.isArray(response.answers)
    ) {
      context.prompt = text.text;
      break;
    }
    if (response.tool_call_id === currentGroupId) continue;
    for (const raw of response.answers) {
      const answer = object(raw);
      if (typeof answer?.value === 'string') {
        if (answer.card_type === 'compile_name') context.name ??= answer.value;
        if (answer.card_type === 'compile_skill')
          context.skill ??= answer.value;
        if (answer.card_type === 'compile_output_type')
          context.output ??= answer.value;
      }
      if (answer?.card_type === 'compile_source' && Array.isArray(answer.value))
        context.sources ??= answer.value.filter(
          (uri): uri is string => typeof uri === 'string',
        );
    }
  }
  return context;
}

export function requestedOutput(
  group: HitlGroup,
  answers: Readonly<Record<string, VikingBotInteractionAnswer>>,
  previous: CompileContext,
) {
  const type = group.cards.find(
    (card) => card.cardType === 'compile_output_type',
  );
  const chosen = type && answers[type.id];
  if (chosen?.kind === 'choice') return chosen.value;
  if (previous.output) return previous.output;
  const skill = group.cards.find((card) => card.cardType === 'compile_skill');
  const selected = skill && answers[skill.id];
  const uri =
    selected?.kind === 'choice'
      ? selected.value
      : (previous.skill ??
        (skill?.request.kind === 'choice' && skill.request.options.length === 1
          ? skill.request.options[0]?.value
          : undefined));
  const output = uri && skillOutput(uri);
  if (output) return output;
  if (/日报|daily report/i.test(previous.prompt ?? '')) return 'markdown';
  if (/wiki/i.test(previous.prompt ?? '')) return 'wiki';
}
