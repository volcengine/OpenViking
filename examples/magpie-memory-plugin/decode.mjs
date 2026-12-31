import { captureMessages, completedReply } from "./capture-messages.mjs";
import { conversationExchanges, describeConversation } from "./conversation.mjs";
import { recallAnchors } from "./recall-ledger.mjs";
import { shapeCapturePayload } from "./shared/capture-utils.mjs";
import { computeTurnPeerPlan } from "./project-peer.mjs";

// Migration fingerprints reproduce v0.2's delivered hashes, including its
// configured peer. New turns stay protocol payloads; only the flow shapes them.
function legacyFingerprints(messages, cfg) {
  const names = {}, indices = [];
  const shapedMessages = messages.flatMap((message, index) => {
    const shaped = shapeCapturePayload(message, message.role, cfg, { toolNameById: names, faithful: true });
    const parts = shaped.parts.length ? shaped.parts : shaped.text ? [{ type: "text", text: shaped.text }] : [];
    if (!parts.length) return [];
    for (const part of parts) if (part.type === "tool" && part.tool_status === "running") names[part.tool_id] = part.tool_name;
    indices.push(index);
    return [{ role: message.role, parts,
      message_kind: parts.every((part) => part.type === "tool") ? "tool_transport" : message.role === "user" ? "user_query" : "assistant_step",
      ...(cfg.peerId ? { peer_id: cfg.peerId } : {}),
    }];
  });
  return { hashes: recallAnchors(shapedMessages), indices };
}

export const legacyHashes = (messages, cfg) => legacyFingerprints(messages, cfg).hashes;

export function decode({ payload, cursor = {}, cfg = {} }) {
  const empty = () => ({ turns: [], cursorAfter: () => cursor });
  const { body, reply, protocol } = payload;
  const conversation = describeConversation(body, protocol);
  if (!conversation) return empty();
  const tail = reply ? completedReply(reply, protocol) : null;
  if (reply && !tail) return empty();
  // A subsequent human turn confirms the preceding completed exchange.
  const history = tail ? [...conversation.messages, ...tail] : conversation.messages.slice(0, conversation.latest);
  const selected = conversationExchanges(history, protocol).filter((exchange) => !exchange.auxiliary)
    .flatMap(({ start, end }) => history.slice(start, end));
  const messages = captureMessages(selected, protocol);
  if (!messages?.length || messages.at(-1).role !== "assistant") return empty();
  const hashes = recallAnchors(messages, {}, protocol);
  let prefix = cursor.hashes || [];
  if (cursor.legacyHashes) {
    const old = legacyFingerprints(messages, cfg);
    if (!cursor.legacyHashes.every((hash, index) => hash === old.hashes[index])) return empty();
    const through = cursor.legacyHashes.length ? old.indices[cursor.legacyHashes.length - 1] + 1 : 0;
    prefix = hashes.slice(0, through);
  }
  if (!prefix.every((hash, index) => hash === hashes[index])) return empty();
  const offset = prefix.length;
  const toolNames = {};
  for (const message of messages) for (const part of Array.isArray(message.content) ? message.content : []) {
    if (part.type === "tool_use") toolNames[part.id] = part.name;
  }
  const newMessages = messages.slice(offset);
  const peerPlan = computeTurnPeerPlan(newMessages, {
    cwd: typeof payload.cwd === "string" ? payload.cwd : "",
    initialSticky: typeof cursor?.projectPeer === "string" ? cursor.projectPeer : "",
    routing: cfg.projectPeerRouting,
  });
  return {
    turns: newMessages.map((message, i) => ({
      role: message.role, content: "", payload: message, turnId: `magpie:${hashes[offset + i]}`,
      // `flow/capture.mjs` turnMessages maps `turn.peer` to message `peer_id`, which
      // addAgentMessages keeps instead of stamping the default workspace peer.
      ...(peerPlan.enabled && peerPlan.turnPeers[i] ? { peer: peerPlan.turnPeers[i] } : {}),
    })),
    toolNames,
    cursorAfter: (count) => ({
      hashes: hashes.slice(0, offset + count),
      // Persist stickiness in the flow cursor only when routing is enabled so
      // default cursors stay byte-for-byte compatible with earlier versions.
      ...(peerPlan.enabled ? { projectPeer: peerPlan.stickyAfter(count) } : {}),
    }),
  };
}
