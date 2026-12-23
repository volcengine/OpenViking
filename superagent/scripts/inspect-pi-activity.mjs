// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// node scripts/inspect-pi-activity.mjs <instance-data-dir> <inbound-seq>
// Read-only comparison. Never copy a session wholesale into the shared journal.
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { activityPayload, cleanActivityText, ACTIVITY_METADATA_TEXT_LIMIT } from '../packages/daemon/src/activity.mjs';

function candidate(row, message) {
  const { kind, detail, field } = row;
  if (kind === 'agent.tool_completed') {
    if (message.role === 'toolResult' && message.toolCallId === detail.toolId &&
        message.toolName === detail.toolName && Boolean(message.isError) === (field === 'error')) {
      return activityPayload(message.content);
    }
  } else if (kind === 'agent.tool_called') {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return;
    const call = message.content.find(b => b.type === 'toolCall' && b.id === detail.toolId && b.name === detail.toolName);
    if (call) return activityPayload(call.arguments);
  } else if (message.role === 'user') {
    const text = typeof message.content === 'string' ? message.content :
      (Array.isArray(message.content) ? message.content : []).filter(b => b?.type === 'text').map(b => b.text).join('\n');
    if (text?.startsWith('[chat=') && text.includes(' event=' + row.event + ' ')) return text;
  }
}

export async function inspectPiActivity(dir, seq) {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Expected a positive inbound sequence');
  const db = new DatabaseSync(join(dir,'superagent.sqlite3'), { readOnly:true });
  const rows = [];
  try {
    const event = db.prepare('SELECT event_id FROM connector_events WHERE seq=?').get(seq)?.event_id;
    if (!event) throw new Error('No such inbound event');
    const records = db.prepare(`SELECT id,kind,detail_json,occurred_at_ms FROM activities
      WHERE kind IN ('agent.turn_started','agent.steered','agent.tool_called','agent.tool_completed')
      AND (inbound_seq=? OR EXISTS (SELECT 1 FROM json_each(detail_json,'$.inboundSeqs') WHERE value=?))`);
    for (const row of records.iterate(seq,seq)) {
      const detail = JSON.parse(row.detail_json);
      if (detail.runtime !== 'pi') continue;
      const field = row.kind === 'agent.tool_completed' ? (detail.error ? 'error' : 'output') : 'input';
      const text = detail[field];
      if (typeof text !== 'string' || text.length !== ACTIVITY_METADATA_TEXT_LIMIT+1 || !text.endsWith('…')) continue;
      if (row.kind.startsWith('agent.tool') && !detail.toolId) continue;
      rows.push({id:row.id,kind:row.kind,at:row.occurred_at_ms,event,field,detail,matches:0});
    }
  } finally { db.close(); }
  if (!rows.length) return [];
  const folder = join(dir,'pi-sessions');
  for (const file of await readdir(folder,{withFileTypes:true})) {
    if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
    const lines = createInterface({input:createReadStream(join(folder,file.name)), crlfDelay:Infinity});
    let lineNo = 0;
    for await (const line of lines) {
      lineNo++;
      if (!line.includes('"message"')) continue;
      let entry;
      try { entry=JSON.parse(line); } catch { continue; }
      const time=Date.parse(entry.timestamp);
      if (entry.type !== 'message' || !entry.message || !Number.isFinite(time)) continue;
      for (const row of rows) {
        if (Math.abs(time-row.at)>60_000) continue;
        const raw=candidate(row,entry.message);
        if (!raw) continue;
        const full=cleanActivityText(raw,Infinity);
        if (full.length<=ACTIVITY_METADATA_TEXT_LIMIT || cleanActivityText(full)!==row.detail[row.field]) continue;
        row.matches++;
        row.match={file:file.name,line:lineNo,text:full};
      }
    }
  }
  return rows.map(({id,kind,field,matches,match})=>({id,kind,field,matches,...(matches===1 && match)}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , dir, seq] = process.argv;
  console.log(JSON.stringify(await inspectPiActivity(dir,Number(seq)),null,2));
}
