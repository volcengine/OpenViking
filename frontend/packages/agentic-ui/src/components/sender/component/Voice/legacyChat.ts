/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  SenderVoiceChatEntry as ChatEntry,
  SenderVoiceChatMessage,
} from "./interface";
import type { RealtimeVoiceMessage } from "../../../../voice/index.js";

function mapRealtimeMessage<Message extends SenderVoiceChatMessage>(
  message: RealtimeVoiceMessage,
  sequence: number,
  prefix: string,
  createMessage: (
    role: SenderVoiceChatMessage["role"],
    content: string,
  ) => Message,
): ChatEntry<Message> {
  return {
    id: `${prefix}-${sequence}-${message.id}`,
    message: createMessage(message.role, message.text),
    status:
      message.status === "streaming"
        ? "updating"
        : message.role === "user"
          ? "local"
          : "success",
  };
}

function entriesMatch<Message extends SenderVoiceChatMessage>(
  left: ChatEntry<Message>,
  right: ChatEntry<Message>,
) {
  return (
    left.status === right.status &&
    left.message.role === right.message.role &&
    left.message.content === right.message.content
  );
}

/** Compatibility-only mapping; new consumers receive onTranscript directly. */
export function syncLegacyTranscripts<Message extends SenderVoiceChatMessage>(
  entries: ChatEntry<Message>[],
  messages: RealtimeVoiceMessage[],
  sequence: number,
  messageIdPrefix: string,
  createMessage: (
    role: SenderVoiceChatMessage["role"],
    content: string,
  ) => Message,
): ChatEntry<Message>[] {
  const nextEntries = [...entries];
  let changed = false;

  for (const realtimeMessage of messages) {
    let nextEntry = mapRealtimeMessage(
      realtimeMessage,
      sequence,
      messageIdPrefix,
      createMessage,
    );
    const index = nextEntries.findIndex((entry) => entry.id === nextEntry.id);
    if (index === -1) {
      if (!nextEntry.message.content.trim()) {
        continue;
      }
      nextEntries.push(nextEntry);
      changed = true;
    } else {
      const existingEntry = nextEntries[index];
      if (
        !nextEntry.message.content.trim() &&
        existingEntry.message.content.trim()
      ) {
        nextEntry = {
          ...nextEntry,
          message: createMessage(
            nextEntry.message.role,
            existingEntry.message.content,
          ),
        };
      }
      if (entriesMatch(existingEntry, nextEntry)) {
        continue;
      }
      nextEntries[index] = nextEntry;
      changed = true;
    }
  }

  return changed ? nextEntries : entries;
}
