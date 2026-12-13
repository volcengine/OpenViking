/**
 * What a session's events carried that its transcript will not: the prompt a
 * host leaves out of its turn-end payload, a tool result only a hook saw. A
 * host's `read` hands a note over. Tool inputs have a short file lock of
 * their own. Other notes are serialized by the session lock.
 */

import { appendFile, readFile, rm } from "node:fs/promises";

import { writeFileAtomic } from "../atomic-write.mjs";
import { parseJsonl } from "./turns.mjs";

const ORPHAN_TTL_MS = 24 * 60 * 60 * 1000;

const notesFile = (stateFile) => `${stateFile}.notes.jsonl`;

export async function appendNote(stateFile, note, now = Date.now()) {
  await appendFile(notesFile(stateFile), `${JSON.stringify({ ...note, at: now })}\n`, { mode: 0o600 });
}

export async function readNotes(stateFile) {
  try {
    return parseJsonl(await readFile(notesFile(stateFile), "utf8"));
  } catch {
    return [];
  }
}

export async function settleToolNotes(stateFile, snapshot, toolNames, pending, complete) {
  const cutoff = Date.now() - ORPHAN_TTL_MS;
  const keep = snapshot.filter((note) => {
    if (!note.toolCallId) return !complete;
    if (Object.hasOwn(toolNames, note.toolCallId)) return Object.hasOwn(pending, note.toolCallId);
    return note.at >= cutoff;
  });
  if (keep.length === snapshot.length) return;
  // Only appenders can run between snapshot and settlement. The session lock
  // serializes cleanups and the short notes lock protects this read/replace.
  const current = await readNotes(stateFile);
  if (current.length < snapshot.length) return;
  const remaining = keep.concat(current.slice(snapshot.length));
  if (!remaining.length) return clearNotes(stateFile);
  await writeFileAtomic(notesFile(stateFile), remaining.map((note) => JSON.stringify(note) + "\n").join(""), { mode: 0o600 });
}

export async function clearNotes(stateFile) {
  await rm(notesFile(stateFile), { force: true });
}
