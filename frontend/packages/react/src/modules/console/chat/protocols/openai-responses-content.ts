import type { VikingBotChatEvent } from '../types.js';
import { asNonEmptyString, asRecord } from './protocol-common.js';

export const REASONING_DELTAS = new Set([
  'response.reasoning_summary_text.delta',
  'response.reasoning_text.delta',
  'response.reasoning_summary.delta',
]);

export const REASONING_DONES = new Set([
  'response.reasoning_summary_text.done',
  'response.reasoning_text.done',
]);

const asIndex = (value: unknown): number | string | undefined =>
  typeof value === 'number' || typeof value === 'string' ? value : undefined;

export class ResponsesContentTracker {
  private textSeen = new Map<string, string>();
  private reasoningSeen = new Map<
    string,
    { text: string; hasDelta: boolean }
  >();

  private textKey(event: Record<string, unknown>, prefix = '') {
    const itemId =
      asNonEmptyString(event.item_id) ??
      asIndex(event.output_index) ??
      'default';
    return `${prefix}${itemId}:${asIndex(event.content_index) ?? 0}`;
  }

  private reasoningKey(event: Record<string, unknown>, eventType: string) {
    const itemId =
      asNonEmptyString(event.item_id) ??
      `reasoning-${asIndex(event.output_index) ?? 0}`;
    const kind =
      eventType.includes('summary') || event.summary_index !== undefined
        ? 'summary'
        : 'content';
    const index =
      kind === 'summary'
        ? (asIndex(event.summary_index) ?? asIndex(event.content_index) ?? 0)
        : (asIndex(event.content_index) ?? 0);
    return `${itemId}:${kind}:${index}`;
  }

  *onTextDelta(
    event: Record<string, unknown>,
    isRefusal: boolean,
  ): Generator<VikingBotChatEvent> {
    const delta = asNonEmptyString(event.delta);
    if (!delta) return;
    const key = this.textKey(event, isRefusal ? 'refusal:' : '');
    this.textSeen.set(key, (this.textSeen.get(key) ?? '') + delta);
    yield { type: 'text', text: delta, delta: true };
  }

  *onTextDone(
    event: Record<string, unknown>,
    isRefusal: boolean,
  ): Generator<VikingBotChatEvent> {
    const text = isRefusal
      ? (asNonEmptyString(event.refusal) ?? asNonEmptyString(event.text))
      : asNonEmptyString(event.text);
    if (!text) return;
    const key = this.textKey(event, isRefusal ? 'refusal:' : '');
    const seen = this.textSeen.get(key);
    if (seen === undefined) {
      this.textSeen.set(key, text);
      yield { type: 'text', text, delta: true };
    } else if (text.startsWith(seen) && text.length > seen.length) {
      this.textSeen.set(key, text);
      yield { type: 'text', text: text.slice(seen.length), delta: true };
    }
  }

  *onReasoningDelta(
    event: Record<string, unknown>,
    eventType: string,
  ): Generator<VikingBotChatEvent> {
    const delta = asNonEmptyString(event.delta);
    if (!delta) return;
    const id = this.reasoningKey(event, eventType);
    const prev = this.reasoningSeen.get(id);
    this.reasoningSeen.set(id, {
      text: (prev?.text ?? '') + delta,
      hasDelta: true,
    });
    yield { type: 'reasoning', text: delta, delta: true, id };
  }

  *onReasoningDone(
    event: Record<string, unknown>,
    eventType: string,
  ): Generator<VikingBotChatEvent> {
    const text = asNonEmptyString(event.text);
    if (!text) return;
    const id = this.reasoningKey(event, eventType);
    const prev = this.reasoningSeen.get(id);
    if (!prev?.hasDelta && prev?.text !== text) {
      this.reasoningSeen.set(id, { text, hasDelta: false });
      yield { type: 'reasoning', text, delta: false, id };
    } else if (prev?.hasDelta && prev.text !== text) {
      this.reasoningSeen.set(id, { text, hasDelta: true });
      yield { type: 'reasoning', text, delta: false, id };
    }
  }

  *emitReasoningItem(
    item: Record<string, unknown>,
    outputIndex?: number,
  ): Generator<VikingBotChatEvent> {
    const itemId = asNonEmptyString(item.id) ?? `reasoning-${outputIndex ?? 0}`;
    const groups: readonly ['summary' | 'content', unknown][] = [
      ['summary', item.summary],
      ['content', item.content],
    ];
    for (const [kind, entries] of groups) {
      if (!Array.isArray(entries)) continue;
      for (let index = 0; index < entries.length; index += 1) {
        const text = asNonEmptyString(asRecord(entries[index])?.text);
        if (!text) continue;
        const id = `${itemId}:${kind}:${index}`;
        const prev = this.reasoningSeen.get(id);
        if (prev?.hasDelta || prev?.text === text) continue;
        this.reasoningSeen.set(id, { text, hasDelta: false });
        yield { type: 'reasoning', text, delta: false, id };
      }
    }
  }

  *emitMessageDone(
    item: Record<string, unknown>,
    outputIndex?: number,
  ): Generator<VikingBotChatEvent> {
    if (!Array.isArray(item.content)) return;
    const itemId = asNonEmptyString(item.id) ?? outputIndex ?? 'default';
    for (let index = 0; index < item.content.length; index += 1) {
      const part = asRecord(item.content[index]);
      const partType = asNonEmptyString(part?.type);
      const text =
        partType === 'refusal'
          ? (asNonEmptyString(part?.refusal) ?? asNonEmptyString(part?.text))
          : partType === 'output_text'
            ? asNonEmptyString(part?.text)
            : undefined;
      if (!text) continue;
      const key = `${partType === 'refusal' ? 'refusal:' : ''}${itemId}:${index}`;
      if (this.textSeen.has(key)) continue;
      this.textSeen.set(key, text);
      yield { type: 'text', text, delta: true };
    }
  }
}
