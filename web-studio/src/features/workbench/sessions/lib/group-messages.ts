import type {
  Message,
  MessagePart,
} from '#/features/workbench/sessions/lib/types/message'

export type RawSessionMessage = Omit<Message, 'role' | 'parts'> & {
  role: Message['role'] | 'system'
  parts?: MessagePart[]
  content?: string
}

/** Presentation only: retain server records and associate tool transports within a turn. */
export function groupMessages(messages: RawSessionMessage[]): Message[] {
  const groups: Message[] = []
  for (const message of messages) {
    if (message.role === 'system') continue
    const rawParts: MessagePart[] = Array.isArray(message.parts)
      ? message.parts
      : typeof message.content === 'string' && message.content.trim()
        ? [{ type: 'text', text: message.content }]
        : []
    const parts = rawParts.filter(
      (part) =>
        part.type !== 'text' ||
        (typeof part.text === 'string' && Boolean(part.text.trim())),
    )
    if (!parts.length) continue
    const transport =
      message.message_kind === 'tool_transport' ||
      (!message.message_kind &&
        message.role === 'user' &&
        parts.every(
          (part) => part.type === 'tool' || part.type === 'tool_result',
        ))
    const role = transport ? 'assistant' : message.role
    const previous = groups.at(-1)
    const sameTurn =
      !previous?.turn_id ||
      !message.turn_id ||
      previous.turn_id === message.turn_id
    if (
      role === 'assistant' &&
      previous?.role === 'assistant' &&
      sameTurn &&
      message.message_kind !== 'checkpoint' &&
      previous.message_kind !== 'checkpoint'
    ) {
      previous.parts = mergeParts(previous.parts, parts)
      previous.turn_id ??= message.turn_id
    } else {
      groups.push({ ...message, role, parts: mergeParts([], parts) })
    }
  }
  return groups
}

function mergeParts(
  existing: MessagePart[],
  incoming: MessagePart[],
): MessagePart[] {
  const parts = [...existing]
  let start = 0
  let iteration: number | undefined
  for (const [index, part] of parts.entries()) {
    if (part.type === 'iteration' && iteration !== part.iteration) {
      start = index + 1
      iteration = part.iteration
    }
  }
  for (const part of incoming) {
    if (part.type === 'iteration' && iteration !== part.iteration) {
      start = parts.length + 1
      iteration = part.iteration
    }
    if (part.type === 'tool' && part.tool_id) {
      const index = parts.findIndex(
        (candidate, candidateIndex) =>
          candidateIndex >= start &&
          candidate.type === 'tool' &&
          candidate.tool_id === part.tool_id,
      )
      if (index >= 0) {
        const previous = parts[index]
        if (previous.type === 'tool')
          parts[index] = {
            ...previous,
            ...part,
            tool_status:
              (previous.tool_status === 'completed' ||
                previous.tool_status === 'error') &&
              (part.tool_status === 'pending' || part.tool_status === 'running')
                ? previous.tool_status
                : part.tool_status,
            tool_input: part.tool_input ?? previous.tool_input,
            tool_output: part.tool_output || previous.tool_output,
          }
        continue
      }
    }
    if (part.type === 'tool_result' && part.tool_id) {
      const index = parts.findIndex(
        (candidate, candidateIndex) =>
          candidateIndex >= start &&
          candidate.type === 'tool' &&
          candidate.tool_id === part.tool_id,
      )
      if (index >= 0) {
        const previous = parts[index]
        if (previous.type === 'tool') {
          parts[index] = {
            ...previous,
            tool_output: part.tool_output || previous.tool_output,
            tool_status: part.is_error ? 'error' : 'completed',
          }
          continue
        }
      }
    }
    parts.push(part)
  }
  return parts
}

export async function normalizeSessionMessagesResponse(
  response: Response,
): Promise<Response> {
  const cloned = response.clone()
  try {
    const payload = (await cloned.json()) as {
      result?: unknown
      [key: string]: unknown
    }
    if (typeof payload.result === 'string' && payload.result.trim()) {
      const rawMessages = payload.result
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as RawSessionMessage)
      const normalized = groupMessages(rawMessages)
        .map((message) => JSON.stringify(message))
        .join('\n')
      const headers = new Headers(response.headers)
      headers.delete('content-length')
      return new Response(JSON.stringify({ ...payload, result: normalized }), {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    }
  } catch {
    // Return the original response if the payload is not a JSONL envelope.
  }
  return response
}
