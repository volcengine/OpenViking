import { OPENVIKING_PLUGIN_KIND, OPENVIKING_PLUGIN_SOURCE } from "./decode.mjs";
import { pluginMessage } from "./host.mjs";
import { stableHash } from "./shared/agent-hook-runtime.mjs";

const START = '<openviking-context source="session-start">\n';
const END = "</openviking-context>";
const HISTORY = '<openviking-context source="session-history">\n';
const SUPERSEDED = "A later OpenViking session-start message supersedes this profile.";

// Consume complete sections emitted by buildProfileBlock, including the inline
// skill-count and peer-profile stubs. Leave unfamiliar shapes on the surface.
function profileParts(message) {
  const source = message?.source;
  if (message?.role !== "user" || source?.form !== "instructions"
    || source.plugin !== OPENVIKING_PLUGIN_SOURCE
    || (source.kind !== OPENVIKING_PLUGIN_KIND && source.kind !== "plugin")
    || message.content?.length !== 1 || message.content[0].type !== "text") return null;
  const text = message.content[0].text;
  if (!text.startsWith(START)) return null;

  let pos = START.length;
  const section = /<(user-profile) uri="[^"\n]+">|<(available-memories|available-skills)>/y;
  while (pos < text.length) {
    section.lastIndex = pos;
    const match = section.exec(text);
    if (!match) break;
    const close = `</${match[1] || match[2]}>\n`;
    const end = text.indexOf(close, section.lastIndex);
    if (end < 0 || /<\/?(?:openviking-context|session-archive|archive-overview)\b/.test(text.slice(section.lastIndex, end))) return null;
    pos = end + close.length;
  }
  if (pos === START.length) return null;
  const rest = text.slice(pos);
  let remainder;
  if (rest === END) remainder = SUPERSEDED;
  else if (rest.startsWith(END + "\n\n" + HISTORY)) remainder = rest.slice(END.length + 2);
  else if (rest.startsWith("<session-archive>\n")) remainder = START + rest;
  else return null;
  // The shared flow hashes the rendered sections, before wrapping or adding an archive.
  return { body: text.slice(START.length, pos - 1), remainder };
}

async function visibleProfiles(session) {
  const profiles = [];
  const nodes = session.surface.nodes.filter(seq => session.isOwnSeq(seq));
  for (const seq of nodes) {
    const event = session.readEvents
      ? (await session.readEvents(seq, seq + 1))[0]
      : session.eventAt(seq); // DSH 0.1.7
    if (event?.type !== "user/message") continue;
    const message = session.deriveEventMessage(event);
    const parts = profileParts(message);
    if (parts) profiles.push({ seq, id: message.id, ...parts });
  }
  return profiles;
}

function retireProfiles(session, profiles) {
  for (const { seq, remainder } of profiles) {
    session.append("user/message", pluginMessage(remainder, { form: "instructions" }), {
      surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
    });
  }
}

// The flow suppressed a resend. Keep the newest visible copy in its original
// position only if its complete profile matches what this resume actually read.
export async function pruneRetainedProfile(session, hash, canDeliver, log) {
  try {
    const end = session.seq;
    const profiles = await visibleProfiles(session);
    if (session.seq !== end || !canDeliver()) return false;
    if (profiles.length > 1 && stableHash(profiles.at(-1).body) === hash) {
      retireProfiles(session, profiles.slice(0, -1));
    }
    return true;
  } catch (error) {
    log(`resume profile: ${error.message}`);
    return false;
  }
}

// Only run when DSH admits a resumed startup message. An idle or rejected
// step must not retire the last profile the model could actually see.
export async function replaceResumedProfile(session, messages, canDeliver, log) {
  const freshIndex = messages.findLastIndex(m => m.source?.resumeProfile === true && profileParts(m) !== null);
  const fresh = messages[freshIndex];
  if (!fresh) return messages;
  const pending = messages.map((m, i) => {
    const parts = i < freshIndex ? profileParts(m) : null;
    return parts ? pluginMessage(parts.remainder, { form: "instructions" }) : m;
  });
  let committed = false;
  try {
    const end = session.seq;
    const profiles = await visibleProfiles(session);
    if (session.seq !== end || !canDeliver()) return messages;
    committed = profiles.some(p => p.id === fresh.id); // recovered inbox claim
    const revisions = profiles.filter(p => p.id !== fresh.id);
    if (!committed && revisions.length === 0) return pending;
    // Commit the new profile before retiring any old copy. If preparation is
    // cancelled, the replacement and its source history can still be replayed.
    if (!committed) {
      session.append("user/message", fresh, { surfaceOp: "append" });
      committed = true;
    }
    retireProfiles(session, revisions);
  } catch (error) {
    log(`resume profile: ${error.message}`);
  }
  if (!committed) return pending;
  const remaining = pending.filter(m => m !== fresh);
  // A driver may have admitted just the startup message. DSH treats an empty
  // first step as a completed turn, so keep its wakeup without a second profile.
  return remaining.length ? remaining : [pluginMessage("OpenViking session-start profile updated.", { form: "notice" })];
}
