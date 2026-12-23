// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectPiActivity } from '../../../scripts/inspect-pi-activity.mjs';
import { cleanActivityText } from '../src/activity.mjs';

test('recover only unique Pi matches, preserve the old journal and reject an ambiguous tail', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pi-history-'));
  const db=new DatabaseSync(join(dir,'superagent.sqlite3'));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  db.exec(`CREATE TABLE connector_events(seq,event_id);
    INSERT INTO connector_events VALUES (1,'evt');
    CREATE TABLE activities(id,kind,detail_json,occurred_at_ms,inbound_seq);`);
  const input='[chat=room event=evt from=Alice] '+'文'.repeat(4100)+' preference';
  const args={text:'a'.repeat(5000),covers:['evt']};
  const tool={toolId:'x',toolName:'reply_message'};
  const insert=db.prepare('INSERT INTO activities VALUES (?,?,?,1000,1)');
  insert.run(1,'agent.turn_started',JSON.stringify({runtime:'pi',input:cleanActivityText(input)}));
  insert.run(2,'agent.tool_called',JSON.stringify({runtime:'pi',...tool,input:cleanActivityText(JSON.stringify(args))}));
  insert.run(3,'agent.tool_completed',JSON.stringify({runtime:'pi',...tool,output:cleanActivityText(input)}));
  mkdirSync(join(dir,'pi-sessions'));
  const path=join(dir,'pi-sessions','session.jsonl');
  const line=(message,at=1000)=>JSON.stringify({type:'message',timestamp:new Date(at).toISOString(),message})+'\n';
  const user={role:'user',content:[{type:'text',text:input}]};
  writeFileSync(path,line(user,100000)+line(user)+
    line({role:'assistant',content:[{type:'toolCall',id:'x',name:tool.toolName,arguments:args}]})+
    line({role:'toolResult',toolCallId:'x',toolName:tool.toolName,content:[{type:'text',text:input}]}));
  const found=await inspectPiActivity(dir,1);
  assert.deepEqual(found.map(r=>r.text),[input,JSON.stringify(args),input]);
  appendFileSync(path,line({role:'user',content:input+' changed'}));
  const [duplicate]=await inspectPiActivity(dir,1);
  assert.equal(duplicate.matches,2);
  assert.equal(duplicate.text,undefined);
  assert.equal(JSON.parse(db.prepare('SELECT detail_json FROM activities WHERE id=1').get().detail_json).input,cleanActivityText(input));
});
