import { access, chmod, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { connectionScope, dataDirectory, flowConfig } from "./scope.mjs";
import { describeConversation, hasNativeContext, recallQuery } from "./conversation.mjs";
import { captureMessages } from "./capture-messages.mjs";
import { legacyHashes } from "./decode.mjs";
import { recallDigest } from "./recall-ledger.mjs";

export const captureDirectory = (cfg, ctx) => join(dataDirectory(cfg), "capture", connectionScope(cfg, ctx));

export const nativeOwnerSignal = (cfg, ctx, body) => cfg.nativeAgents.includes(ctx.agent) || hasNativeContext(body, ctx.protocol);

export async function nativeOwner(cfg, ctx, body, { cleanup = true } = {}) {
  const detected = nativeOwnerSignal(cfg, ctx, body);
  if (!ctx.session?.trim()) return detected;
  const directory = captureDirectory(cfg, ctx), marker = join(directory, "native-owner");
  if (detected) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const file = await open(marker, "a", 0o600);
    await file.close();
  } else {
    try { await access(marker); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }
  // Both queues belong only to this connection/session. Sent flow cursor and
  // recall ledger remain as evidence, but this sticky marker prevents reuse.
  if (cleanup) {
    await rm(join(directory, "pending"), { recursive: true, force: true });
    await rm(flowConfig(cfg, connectionScope(cfg, ctx)).pendingDir, { recursive: true, force: true });
  }
  return true;
}

/** Keep v0.2's derived identity and binding so upgrades cannot join old text. */
export function captureContext(body, ctx, cfg) {
  const conversation = describeConversation(body, ctx.protocol, { allowNativeContext: true });
  if (!conversation) return { ctx, conversation, first: "" };
  const normalized = captureMessages([conversation.messages[conversation.users[0]]], ctx.protocol);
  const first = normalized && legacyHashes(normalized, cfg)[0];
  const firstId = first ? `magpie:${first}` : "";
  if (!ctx.session?.trim() && firstId && (cfg.captureWithoutSession || cfg.nativeAgents.includes(ctx.agent) || hasNativeContext(body, ctx.protocol))) {
    ctx = { ...ctx, derivedSession: true, session: `derived-${recallDigest(JSON.stringify([ctx.agent || "", ctx.cwd || "", ctx.protocol, firstId]))}` };
  }
  return { ctx, conversation, first: firstId };
}

export async function prepareCapture(body, ctx, cfg, conversation, first) {
  if (!cfg.autoCapture || !ctx.session?.trim() || !first) return false;
  const before = captureMessages(conversation.messages.slice(0, conversation.users[0]), ctx.protocol);
  if (!before || before.length) return false;
  const directory = captureDirectory(cfg, ctx), binding = join(directory, "start");
  try {
    if (await readFile(binding, "utf8") !== first) return false;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (!conversation.fresh || conversation.users.length !== 1) return false;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    let file;
    try { file = await open(binding, "wx", 0o600); await file.writeFile(first); }
    catch (error) { if (error.code === "EEXIST") return (await readFile(binding, "utf8")) === first; throw error; }
    finally { await file?.close(); }
  }
  return true;
}

export function flowPayload(body, ctx, cfg, conversation) {
  const scope = ctx.session?.trim() ? connectionScope(cfg, ctx)
    : recallDigest(`${connectionScope(cfg, ctx)}:${conversation.anchors[conversation.users[0]]}`);
  return { scope, cwd: ctx.cwd || null, query: recallQuery(conversation, ctx.protocol, ctx.query), anchor: conversation.anchors[conversation.latest],
    body, protocol: ctx.protocol, legacyPath: join(dataDirectory(cfg), "capture", "state", `${scope}.json`) };
}

export async function finishMigration(cfg, scope) {
  // Delete snapshots only after the flow persisted a cursor, including the
  // adopted legacy prefix. Unreadable/unmatched old history keeps its evidence.
  try {
    const state = JSON.parse(await readFile(join(cfg.hookStateDir, "magpie", `${scope}.json`), "utf8"));
    if (Array.isArray(state.cursor?.hashes)) await rm(join(dataDirectory(cfg), "capture", scope, "pending"), { recursive: true, force: true });
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}
