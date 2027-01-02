import { OPENVIKING_PLUGIN_KIND, OPENVIKING_PLUGIN_SOURCE } from "./decode.mjs";
import { pluginMessage } from "./host.mjs";
import { DIGEST_HEADER } from "./shared/recall-compress-core.mjs";
import { RECALL_CONTEXT_TEMPLATE } from "./shared/recall-core.mjs";

const [PREFIX, SUFFIX] = RECALL_CONTEXT_TEMPLATE.split("{context}");

// The renderer escapes nested memory tags. Read URIs from the envelope
// only, never from a link or example inside a retrieved document.
function entryUris(body) {
  const uris = [];
  let hasBody = false;
  for (const entry of body.split(/\n(?=<memory )/)) {
    const match = /^<memory uri="(viking:\/\/[^"<\r\n]+)"(?: (?:type|score|detail)="[^"<\r\n]*")*(?: ?\/>|>([\s\S]*)<\/memory>)$/.exec(entry);
    if (!match) return null;
    const [, uri, content] = match;
    if (content && /<\/?memory(?=[\s/>])/i.test(content)) return null;
    uris.push(uri);
    if (content?.trim()) hasBody = true;
  }
  return hasBody ? uris : null;
}

// Compressed recall cites each bullet. Raw retrieval uses scored URI
// lines followed by optional text. Leave uncited and URI-only blocks alone.
function textUris(body) {
  const lines = body.split("\n");
  const uris = new Set();
  if (lines[0] === DIGEST_HEADER) {
    for (const line of lines.slice(1)) {
      const cited = line.match(/viking:\/\/[^\s<>"')\]]+/g);
      if (!line.startsWith("- ") || !cited) return null;
      for (const uri of cited) uris.add(uri);
    }
  } else {
    // formatFallback pairs an address and its text with the same score.
    let hasBody = false;
    let prefix;
    for (const line of lines) {
      const match = /^(- \[(?:memory|skill) \d+%\] )(viking:\/\/[^"<]+)$/.exec(line);
      if (match) {
        prefix = match[1];
        uris.add(match[2]);
      } else if (prefix && line.startsWith(prefix)) {
        prefix = undefined;
        hasBody = true;
      } else if (!hasBody || prefix || line.startsWith("- [")) {
        return null;
      }
    }
    if (!hasBody) return null;
  }
  return Array.from(uris, uri => uri.replaceAll("&", "&amp;"));
}

// form describes the injection hook. A pre-step can also carry a profile,
// an archive and a history pointer, including after compaction.
function foldedRecall(message) {
  const source = message?.source;
  if (message?.role !== "user" || source?.form !== "recall" || source.plugin !== OPENVIKING_PLUGIN_SOURCE
    || (source.kind !== OPENVIKING_PLUGIN_KIND && source.kind !== "plugin")
    || message.content?.length !== 1 || message.content[0].type !== "text") return null;
  const text = message.content[0].text;
  const start = text.indexOf(PREFIX);
  if (start < 0 || (start > 0 && !text.endsWith("</openviking-context>\n\n", start))) return null;
  const end = text.indexOf(SUFFIX, start + PREFIX.length);
  if (end < 0) return null;
  const body = text.slice(start + PREFIX.length, end);
  const uris = body.startsWith("<memory ") ? entryUris(body) : textUris(body);
  if (!uris?.length) return null;
  const pointers = uris.map(uri => '<memory uri="' + uri + '" detail="uri" />').join("\n");
  return text.slice(0, start) + '<openviking-context source="recall-uris">\n' + pointers + text.slice(end);
}

// The incoming message is still in the pre-step batch. Count it before DSH
// builds this request. Only a resume or an interrupted scan can have a backlog.
export async function trimRecallWindow(session, limit, incoming, sweep, canDeliver) {
  const fresh = foldedRecall(incoming);
  if (!sweep && !fresh) return true;
  let count = fresh ? 1 : 0;
  const end = session.seq;
  const nodes = session.surface.nodes;
  const replacements = [];
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (session.seq !== end) return false;
    const seq = nodes[i];
    if (!session.isOwnSeq(seq)) continue;
    const event = session.readEvents
      ? (await session.readEvents(seq, seq + 1))[0]
      : session.eventAt(seq);
    if (event?.type !== "user/message") continue;
    const folded = foldedRecall(session.deriveEventMessage(event));
    if (!folded) continue;
    count++;
    if (count <= limit) continue;
    replacements.push({ seq, folded });
    if (!sweep) break;
  }
  if (session.seq !== end || !canDeliver()) return false;
  for (const { seq, folded } of replacements) {
    session.append("user/message", pluginMessage(folded, { form: "recall" }), {
      surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
    });
  }
  return true;
}
