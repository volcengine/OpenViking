// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TaskManager } from '../src/tasks.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { executeTasksCommand, executeWorkerCommand, refreshesCard, taskStatusLine } from '../src/task-commands.mjs';
import { executeCommand, helpText, parseCommand } from '../src/commands.mjs';
import { Store } from '../src/store.mjs';
import { allowsDirectDelegation, directDelegation } from '../src/lark-delegation.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const OWNER_DM = { chatType: 'p2p', senderType: 'user', senderId: 'ou_owner' };
const connectors = { isOwner: (event) => event.senderId === 'ou_owner' };

function setup(t, { now = Date.now } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'task-commands-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, message_id TEXT, event_json TEXT, chat_id TEXT, connector_instance TEXT, tenant_key TEXT, kind TEXT);
    CREATE TABLE cognition_journal (seq INTEGER PRIMARY KEY, inbound_seq INTEGER, chat_id TEXT, thread_id TEXT,
      kind TEXT, status TEXT, text TEXT, detail_json TEXT);
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, inbound_seq INTEGER, remote_message_id TEXT);
    CREATE TABLE chat_sources (chat_id TEXT PRIMARY KEY, name TEXT);
    INSERT INTO chat_sources VALUES ('oc_group', 'OpenViking 用户群');`);
  const turns = [];
  const executor = {
    start({ task }) {
      let finish;
      const turn = { task, done: new Promise((resolve) => { finish = resolve; }) };
      turn.finish = (result = { text: '' }) => finish(result);
      turns.push(turn);
      return { done: turn.done, stop: () => finish({ text: '', error: 'stopped' }) };
    },
  };
  const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db, config: { workspace }, executor, inbox, now, lineFor: (row) => `[chat=${row.chat_id} event=${row.event_id}] ${row.content}` });
  t.after(() => { tasks.shutdown(); inbox.stop(); });
  let seq = 0;
  const row = (fields = {}) => {
    seq += 1;
    return { seq, event_id: `e${seq}`, connector_instance: 'lark', source: 'lark', scope_key: 'lark:oc_group:omt_1', chat_id: 'oc_group',
      thread_id: 'omt_1', message_id: `om_${seq}`, chat_type: 'group', sender_id: 'ou_alice', content: `line ${seq}`, ...fields };
  };
  const run = (arg) => executeTasksCommand({ name: 'tasks', arg }, { event: OWNER_DM, connectors, tasks, now: now() });
  return { tasks, turns, row, run, db };
}

describe('/tasks', () => {
  it('is for the owner in a direct chat, and says so on an instance without workers', (t) => {
    const { tasks } = setup(t);
    for (const event of [{ ...OWNER_DM, chatType: 'group' }, { ...OWNER_DM, senderId: 'ou_alice' }, { ...OWNER_DM, senderType: 'bot' }]) {
      assert.match(executeTasksCommand({ name: 'tasks', arg: '' }, { event, connectors, tasks }).text, /^仅限已绑定的 owner 在与机器人的私聊中使用 \/tasks。$/);
    }
    assert.match(executeTasksCommand({ name: 'tasks', arg: '' }, { event: OWNER_DM, connectors, tasks: null }).text, /没有启用 workers 调度/);
  });

  it('lists live tasks with what each is doing, the last ones that ended, and the slots in use', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    assert.match(run('').text, /^还没有后台任务。/);
    tasks.create({ rows: [row({ content: '排查令牌刷新失败' })], title: '排查飞书 Watch 令牌刷新失败', requester: '陈晓斌', runtime: 'pi' });
    tasks.create({ rows: [row()], title: '核实账号能否改名', requester: 'Bob', runtime: 'pi' });
    tasks.report('t2', { state: 'needs_user', question: '是哪个 account？' });
    turns[1].finish({ text: '' });
    tasks.create({ rows: [row()], title: '解读 0.5.4 更新', requester: 'Carol', runtime: 'pi', parent: 't1' });
    tasks.report('t3', { state: 'done', draft: '0.5.4 改了…' });
    turns[2].finish({ text: '' });
    await settle();
    tasks.settleReports({ taskIds: ['t3'] });
    const text = run('').text;
    assert.match(text, /^后台任务：运行中 1 · 排队 0 · 等待回复 1 · 共 3 个 · worker 槽位 1\/3（跟进预留 0\/1）\n/);
    assert.match(text, /\n进行中\nt1 运行 不到 1 分钟（第 1 次运行）「排查飞书 Watch 令牌刷新失败」陈晓斌 · OpenViking 用户群 · 话题\n\n/);
    assert.match(text, /\n等待回复\nt2 等 Bob 回复 不到 1 分钟「核实账号能否改名」Bob · OpenViking 用户群 · 话题 · 结果待 router 转发\n/);
    assert.match(text, /\n最近结束\nt3 完成 · 不到 1 分钟前「解读 0\.5\.4 更新」Carol · OpenViking 用户群 · 话题 · 跟进 t1 · 结果已了结\n/);
    assert.match(text, /\n用法：\/tasks 查看任务/);
    assert.equal(taskStatusLine(tasks), '后台任务：运行中 1 · 等待回复 1（/tasks 查看）');
    assert.equal(taskStatusLine(null), '');
  });

  it('shows how long each task ran and between which two moments, a reopened round on its own', async (t) => {
    let at = new Date(2025, 10, 23, 22, 0, 0).getTime();
    const { tasks, turns, row, run } = setup(t, { now: () => at });
    tasks.create({ rows: [row()], title: '跨年的任务', runtime: 'pi' });
    at = new Date(2026, 10, 23, 23, 0, 0).getTime();
    tasks.report('t1', { state: 'done', draft: '好了' });
    turns[0].finish({ text: '' });
    await settle();
    at = new Date(2026, 10, 24, 22, 0, 0).getTime();
    tasks.create({ rows: [row()], title: '过夜的任务', runtime: 'pi' });
    at = new Date(2026, 10, 25, 1, 30, 0).getTime();
    tasks.report('t2', { state: 'done', draft: '好了' });
    turns[1].finish({ text: '' });
    await settle();
    tasks.create({ rows: [row()], title: '还在跑的任务', runtime: 'pi' });
    at += 25 * 60_000;
    // One row per task under its section heading, a table without a header:
    // the id, the status tag, the title over span, requester, place and (once
    // ended) what became of the result in grey, then the length.
    const cells = (element) => element.columns.map((column) => column.elements[0].content);
    const entryOf = (id) => {
      const { elements } = run('').card.body;
      const index = elements.findIndex((element) => element.tag === 'column_set' && cells(element)[0] === `**${id}**`);
      assert.notEqual(index, -1, `${id} is listed`);
      const section = elements.slice(0, index).findLast((element) => /^\*\*[^*]+\*\*$/.test(element.content ?? '')).content.slice(2, -2);
      const [key, tag, body, length] = cells(elements[index]);
      const [title, detail] = body.split('\n');
      const grey = (text) => /^<font color='grey'>(.*)<\/font>$/.exec(text)[1];
      const [span, ...rest] = grey(detail).split(' · ');
      return { section, head: `${key} ${tag} ${title}`, elapsed: grey(length), span, rest };
    };
    assert.equal(run('').card.body.elements.some((element) => element.tag === 'table'), false);
    const live = entryOf('t3');
    assert.equal(live.section, '进行中');
    assert.equal(live.head, "**t3** <text_tag color='blue'>运行中</text_tag> 还在跑的任务");
    assert.deepEqual(live.rest, ['未知', 'OpenViking 用户群', '话题'], 'a task at work has no result yet');
    const ended = entryOf('t2');
    assert.equal(ended.section, '最近结束');
    assert.equal(ended.head, "**t2** <text_tag color='green'>完成</text_tag> 过夜的任务");
    assert.deepEqual(ended.rest, ['未知', 'OpenViking 用户群', '话题', '待转发'], 'an ended task says what became of its result');
    assert.equal(ended.elapsed, '3 小时 30 分', 'its length, not how long ago it ended');
    assert.equal(ended.span, '11-24 22:00 → 11-25 01:30');
    assert.equal(live.elapsed, '25 分钟');
    assert.equal(live.span, '11-25 01:30 → 进行中');
    assert.equal(entryOf('t1').span, '2025-11-23 22:00 → 2026-11-23 23:00', 'a year apart shows the years');
    // A new round is measured from when it was asked, not from the task's age.
    at = new Date(2026, 10, 25, 10, 0, 0).getTime();
    tasks.route('t2', [row({ content: '再改一下' })], 'owner');
    await settle();
    tasks.report('t2', { state: 'done', draft: '改好了' });
    at += 5 * 60_000;
    turns.at(-1).finish({ text: '' });
    await settle();
    const again = entryOf('t2');
    assert.equal(again.elapsed, '5 分钟');
    assert.equal(again.span, '11-25 10:00 → 10:05');
  });

  it('shows a task that ended blocked among those that ended, never as one in progress', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    tasks.create({ rows: [row()], title: '推送 slugify 修复', requester: 'Alice', runtime: 'pi' });
    tasks.report('t1', { state: 'blocked', summary: '没有仓库写权限', draft: '修好了，但没有写权限，推不上去' });
    turns[0].finish({ text: '' });
    await settle();
    const text = run('').text;
    assert.match(text, /^后台任务：运行中 0 · 排队 0 · 等待回复 0 · 共 1 个 · worker 槽位 0\/3/);
    assert.doesNotMatch(text, /进行中|等待回复\n/);
    assert.match(text, /\n最近结束\nt1 受阻 · 不到 1 分钟前「推送 slugify 修复」Alice · OpenViking 用户群 · 话题 · 结果待 router 转发\n/);
    assert.equal(taskStatusLine(tasks), '', '/status counts no task at work');
    assert.match(run('t1').text, /\n状态：受阻 · 不到 1 分钟前\n/);
    assert.match(run('stop t1').text, /^t1 已结束（受阻），无需停止。$/);
  });

  it('lists the questions nobody answered for days apart, in one line at the end', async (t) => {
    const day = 86_400_000;
    let at = Date.parse('2026-11-01T00:00:00Z');
    const { tasks, turns, row, run } = setup(t, { now: () => at });
    for (const [index, name] of ['Alice', 'Bob'].entries()) {
      tasks.create({ rows: [row()], title: `问 ${name}`, requester: name, runtime: 'pi' });
      tasks.report(`t${index + 1}`, { state: 'needs_user', question: '哪个？' });
      turns[index].finish({ text: '' });
      await settle();
      at += 4 * day;
    }
    const text = run('').text;
    assert.match(text, /^后台任务：运行中 0 · 排队 0 · 等待回复 1 · 久未回复 1 · 共 2 个 · /);
    assert.match(text, /\n等待回复\nt2 等 Bob 回复 4 天「问 Bob」/);
    assert.match(text, /\n久未回复（5 天以上无动静，router 的任务提示里不再出现；\/tasks stop <编号> 可关闭）\nt1 等 Alice 8 天\n\n用法：/);
    assert.equal(taskStatusLine(tasks), '后台任务：等待回复 1 · 久未回复 1（/tasks 查看）');
    assert.match(run('t1').text, /\n状态：等 Alice 回复 8 天（久未回复：router 的任务提示里不再出现/);
  });

  it('shows one task: its request, follow-ups and their fate, and its reports and their delivery', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    tasks.create({ rows: [row({ content: '查一下 X 为什么慢' })], title: '查 X', requester: 'Alice', note: 'Alice 只要上周', runtime: 'pi' });
    tasks.route('t1', [row({ content: '只看上周的' })], 'owner');
    tasks.check('t1');
    tasks.route('t1', [row({ content: '帮我订个会议室' })], 'owner');
    tasks.handBack('t1', [tasks.unseen('t1')[0].id], '不是这个任务');
    tasks.route('t1', [row({ content: '我们这边也慢' })], 'context');
    tasks.report('t1', { state: 'done', draft: '慢在缺索引', artifacts: ['https://github.com/x/pull/1'] });
    turns[0].finish({ text: '' });
    await settle();
    const { ok, text } = run('t1');
    assert.equal(ok, true);
    assert.match(text, /^t1「查 X」\n状态：完成 · 不到 1 分钟前\n请求人：Alice · OpenViking 用户群 · 话题 · 创建于 \d\d-\d\d \d\d:\d\d\nrouter 备注：Alice 只要上周\nRuntime：pi\n请求：\n  查一下 X 为什么慢\n/);
    assert.match(text, /用户追加消息与额外上下文（3）：\n  （追加：[^\n]*）\n  .* 第 1 轮 · 追加 · 已读：只看上周的\n  .* 第 1 轮 · 已退回 · —：帮我订个会议室\n  .* 第 1 轮 · 背景 · 未读：我们这边也慢\n/);
    assert.match(text, /结果：\n  （每轮结束时[^\n]*）\n  .* 第 1 轮 · 完成 · 待 router 转发：慢在缺索引\n/);
    assert.match(text, /产出：https:\/\/github\.com\/x\/pull\/1\nworker 运行次数：1 · 目录：/);
    assert.match(run('t9').text, /^没有任务 t9。/);
    assert.match(run('nonsense').text, /^用法：/);
  });

  it('shows the requests that reopened a task after it ended, each with its fate', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    tasks.create({ rows: [row({ content: '实现 slugify 并开个 PR' })], title: 'slugify PR', requester: 'Alice', runtime: 'pi' });
    tasks.report('t1', { state: 'done', draft: 'PR 已开' });
    turns[0].finish({ text: '' });
    await settle();
    tasks.route('t1', [row({ content: '函数改名叫 toSlug' })], 'owner', { requester: 'Bob' });
    const { text } = run('t1');
    assert.match(text, /\n请求：\n  实现 slugify 并开个 PR\n之后的请求（1）：\n  \d\d-\d\d \d\d:\d\d 第 2 次 · Bob（进行中）：函数改名叫 toSlug\n/);
    assert.doesNotMatch(text, /用户追加消息与额外上下文/, 'a request that reopened the task is not a follow-up');
    assert.match(run('').text, /\nt1 运行 不到 1 分钟（第 2 次运行）「slugify PR」Alice · OpenViking 用户群 · 话题 · 2 次请求\n/);
  });

  it('shows how much the task directories take, and a directory that was cleaned', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    tasks.create({ rows: [row()], title: 'A', runtime: 'pi' });
    fs.writeFileSync(path.join(tasks.get('t1').workdir, 'a.bin'), randomBytes(2 * 1024 * 1024));
    assert.doesNotMatch(run('').text, /任务目录/, 'not before the first sweep');
    await tasks.sweepDirs();
    assert.match(run('').text, /\n任务目录占用 2 MB（上限 20\.0 GB）\n/);
    tasks.report('t1', { state: 'done', draft: 'a' });
    turns[0].finish({ text: '' });
    await settle();
    tasks.config.taskDirBudgetGb = 1e-12;
    await tasks.sweepDirs();
    assert.match(run('t1').text, /目录：.*tasks[\\/]t1（已清理）$/);
  });

  it('stops a live task, and refuses an ended one', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    tasks.create({ rows: [row()], title: '长任务', runtime: 'pi' });
    tasks.route('t1', [row({ content: '顺便看下 Y' })], 'owner');
    const stopped = run('stop t1 跑太久了');
    assert.equal(stopped.ok, true);
    assert.match(stopped.text, /^已停止 t1「长任务」。请求人不会自动收到通知/);
    assert.deepEqual(stopped.card.header, { template: 'grey', title: { tag: 'plain_text', content: '已停止 t1' } });
    assert.deepEqual(stopped.card.body.elements.map((element) => element.text.content),
      ['长任务', '请求人不会自动收到通知。未读的追加消息已交回 Router。']);
    assert.equal(tasks.get('t1').status, 'stopped');
    assert.equal(turns[0].task.id, 't1');
    assert.match(tasks.inbox.entries.at(-1).item.text, /^\[task handback\] task=t1 [\s\S]*顺便看下 Y$/);
    assert.match(run('stop t1').text, /^t1 已结束（已停止），无需停止。$/);
    assert.match(run('stop t7').text, /^没有任务 t7。$/);
  });

  it('ends both cards with a refresh button that runs the /tasks that drew them, and when they were drawn', async (t) => {
    const at = new Date(2026, 10, 24, 9, 5, 7).getTime();
    const { tasks, turns, row, run } = setup(t, { now: () => at });
    tasks.create({ rows: [row()], title: '长任务', runtime: 'pi' });
    tasks.create({ rows: [row()], title: '短任务', runtime: 'pi' });
    tasks.report('t2', { state: 'done', draft: '好了' });
    turns[1].finish({ text: '' });
    await settle();
    const elements = (card) => card.body.elements;
    const flat = (card) => elements(card).flatMap((element) => element.tag === 'column_set'
      ? element.columns.flatMap((column) => column.elements) : [element]);
    const button = (card) => flat(card).find((element) => element.tag === 'button');
    const footer = (card) => flat(card).filter((element) => element.tag === 'div').at(-1).text.content;

    const overview = run('').card;
    assert.deepEqual(button(overview).behaviors, [{ type: 'callback', value: { superagent_command: '/tasks', arg: '', refresh: true } }]);
    // The grey strip of counts and the task rows are column_sets too; the controls are the last one.
    const sets = elements(overview).filter((element) => element.tag === 'column_set');
    const [counts, row1] = [sets[0], sets.at(-1)];
    assert.equal(counts.background_style, 'grey');
    assert.deepEqual(counts.columns.map((column) => column.elements[0].content),
      ["<font color='grey'>运行中</font>\n**1**", "<font color='grey'>排队</font>\n**0**", "<font color='grey'>等待回复</font>\n**0**"]);
    assert.deepEqual(row1.columns[0].elements[0].options.map((option) => option.value), ['t1', 't2']);
    assert.deepEqual(row1.columns.map((column) => column.elements[0].tag), ['select_static', 'button'], 'the dropdown and the button side by side');
    assert.match(footer(overview), /^更新于 09:05:07 · 共 2 个 · worker 槽位 1\/3（跟进预留 0\/1） · \/tasks <编号> 查看详情/);

    const live = run('t1').card;
    assert.deepEqual(button(live).behaviors, [{ type: 'callback', value: { superagent_command: '/tasks', arg: 't1', refresh: true } }]);
    assert.match(footer(live), /^更新于 09:05:07 · worker 运行 1 次 · 目录 .*tasks[\\/]t1 · \/tasks stop t1 \[原因\] 停止任务 · \/tasks 查看全部任务$/);
    assert.equal(button(run('t2').card).behaviors[0].value.arg, 't2', 'an ended task refreshes too');
    assert.match(footer(run('t2').card), /^更新于 09:05:07 · worker 运行 1 次 · 目录 .*tasks[\\/]t2 · \/tasks 查看全部任务$/);
  });

  it('redraws in place only on a refresh button pressed on a card', () => {
    const press = (value, parentId = 'om_card123456789') => ({ messageType: 'card_action', parentId, data: { interaction: { value } } });
    assert.equal(refreshesCard(press({ superagent_command: '/tasks', arg: '', refresh: true })), true);
    assert.equal(refreshesCard(press({ superagent_command: '/tasks' })), false, 'a task picked opens as a new card');
    assert.equal(refreshesCard(press({ superagent_command: '/tasks', arg: '', refresh: true }, null)), false);
    assert.equal(refreshesCard({ messageType: 'text', parentId: 'om_card123456789', data: {} }), false);
  });

  it('dispatches task queries and adds the tasks at work to /status', async () => {
    assert.deepEqual(parseCommand('/tasks t3'), { name: 'tasks', arg: 't3' });
    assert.match(helpText({}), /\/tasks \[编号 \| stop 编号\] — 查看或停止后台任务/);
    const runtime = { snapshot: async () => ({ runtime: 'pi', model: 'm', work: { working: false, connected: true } }) };
    assert.deepEqual(await executeCommand({ name: 'tasks', arg: '' }, runtime, { tasks: () => ({ ok: true, text: 'listed' }) }), { ok: true, text: 'listed' });
    assert.match((await executeCommand({ name: 'tasks', arg: '' }, runtime)).text, /当前环境不支持 \/tasks。/);
    const status = await executeCommand({ name: 'status', arg: '' }, runtime, { statusExtra: () => '后台任务：运行中 1（/tasks 查看）' });
    assert.match(status.text, /^状态：空闲\n[\s\S]*\n后台任务：运行中 1（\/tasks 查看）$/);
  });
});

describe('/tasks in a group', () => {
  const GROUP = { chatType: 'group', chatId: 'oc_group', senderType: 'user', senderId: 'ou_alice' };
  const ask = (tasks, event, arg = '', name = 'tasks') => executeTasksCommand({ name, arg }, { event, connectors, tasks, publicView: true });

  it('shows the group tasks in the shared overview card without refresh or a task selector', async (t) => {
    const { tasks, turns, row, run } = setup(t);
    tasks.create({ rows: [row({ content: '本群任务' })], title: '本群的任务', requester: 'Alice', runtime: 'pi' });
    tasks.create({ rows: [row({ chat_id: 'oc_other', scope_key: 'lark:oc_other:omt_1', message_id: 'om_other1', content: '别的群任务' })],
      title: '别的群的任务', requester: 'Bob', runtime: 'pi' });
    tasks.create({ rows: [row({ chat_id: 'oc_dm', chat_type: 'p2p', scope_key: 'lark:oc_dm', thread_id: null, message_id: 'om_dm1', content: '私聊任务' })],
      title: '私聊的任务', requester: 'Carol', runtime: 'pi' });
    turns.forEach((turn) => turn.finish({ text: '' }));
    await settle();

    const listed = await ask(tasks, GROUP);
    assert.equal(listed.ok, true);
    assert.match(listed.text, /^本群的后台任务：/);
    assert.match(listed.text, /「本群的任务」Alice/);
    assert.doesNotMatch(listed.text, /别的群的任务|私聊的任务/);
    assert.match(listed.text, /共 1 个/);
    assert.equal(listed.card.schema, '2.0');
    assert.deepEqual(listed.card.header, { template: 'indigo', title: { tag: 'plain_text', content: '本群的后台任务' } });
    assert.match(listed.card.body.elements.at(-1).text.content, /共 1 个 · worker 槽位/);
    assert.ok(listed.card.body.elements.some((element) => element.tag === 'column_set'
      && element.columns[0].elements[0].content === '**t1**' && /^本群的任务\n/.test(element.columns[2].elements[0].content)));
    assert.doesNotMatch(JSON.stringify(listed.card), /callback|select_static|别的群的任务|私聊的任务/);
    // The owner still sees every chat's tasks.
    assert.match(run('').text, /别的群的任务/);
    assert.match(run('').text, /私聊的任务/);
  });

  it('opens a group task with /task while private task cards keep their refresh button', async (t) => {
    const { tasks, row, run } = setup(t);
    tasks.create({ rows: [row({ content: '本群任务' })], title: '本群的任务', requester: 'Alice', runtime: 'pi' });
    const group = await ask(tasks, GROUP, 't1', 'task');
    assert.equal(group.ok, true);
    assert.equal(group.card.header.title.content, 't1「本群的任务」');
    assert.match(group.text, /状态：运行/);
    assert.doesNotMatch(JSON.stringify(group.card), /callback|select_static|停止任务/);
    assert.equal((await ask(tasks, { ...GROUP, chatId: 'oc_other' }, 't1', 'task')).ok, false);
    assert.match(JSON.stringify(run('t1').card), /callback/);
    const privateTask = executeTasksCommand({ name: 'task', arg: 't1' }, { event: OWNER_DM, connectors, tasks });
    assert.equal(privateTask.card.header.title.content, group.card.header.title.content);
  });

  it('keeps task control commands in the owner direct chat', async (t) => {
    const { tasks, row } = setup(t);
    tasks.create({ rows: [row({ content: '本群任务' })], title: '本群的任务', requester: 'Alice', runtime: 'pi' });
    for (const arg of ['t1', 'stop t1', 'stop t1 不需要了']) {
      const refused = await ask(tasks, GROUP, arg);
      assert.equal(refused.ok, false, arg);
      assert.match(refused.text, /停止任务请在私聊里用/);
    }
    assert.equal(tasks.isLive(tasks.get('t1')), true);
  });

  it('says so when the instance has no worker scheduler', async (t) => {
    assert.match((await ask(null, GROUP)).text, /^这个实例没有启用后台任务。$/);
  });
});

describe('/worker delegation', () => {
  const dm = { ...OWNER_DM, source: 'lark', connectorInstance: 'lark-work' };
  const accounts = { isOwner: (event) => event.connectorInstance === 'lark-work' && connectors.isOwner(event) };
  function setupCommand(t) {
    const store = new Store(':memory:', {});
    t.after(() => store.close());
    const settings = new WorkerSettings({ store });
    const run = (arg = '', event = dm, tasks = {}) => executeWorkerCommand(parseCommand('/worker delegation ' + arg),
      { event, connectors: accounts, tasks, settings, snapshot: () => assert.fail('unexpected model probe') });
    return { store, run };
  }

  it('shows and changes the instance policy used for each direct request', async (t) => {
    const { store, run } = setupCommand(t);
    const allowed = () => allowsDirectDelegation(store, accounts, { ...dm, senderId: 'other' });
    assert.match((await run()).text, /默认/);
    assert.equal((await run('default')).ok, true);
    assert.equal(directDelegation(store).revision, 'initial');
    assert.equal(allowed(), true);
    assert.match((await run('owner')).text, /仅实例所有者/);
    assert.equal(allowed(), false);
    const saved = directDelegation(store);
    assert.match((await run()).text, /仅实例所有者/);
    await run('owner');
    assert.deepEqual(directDelegation(store), saved);
    assert.equal((await run('default')).ok, true);
    assert.equal(allowed(), true);
    assert.notEqual(directDelegation(store).revision, saved.revision);
    assert.match(helpText({}), /\/worker delegation/);
    assert.doesNotMatch(helpText({}, { publicView: true }), /delegation/);
  });

  it('requires a verified Lark owner in a direct chat and exact arguments', async (t) => {
    const { store, run } = setupCommand(t);
    for (const change of [{ source: 'slack' }, { chatType: 'group' }, { senderType: 'bot' },
      { senderId: 'other' }, { connectorInstance: 'lark-other' }]) {
      assert.equal((await run('', { ...dm, ...change })).ok, false);
      assert.equal((await run('owner', { ...dm, ...change })).ok, false);
    }
    assert.equal((await run('owner', dm, null)).ok, false);
    assert.equal((await run('owner default')).ok, false);
    assert.equal((await run('on')).ok, false);
    assert.equal(directDelegation(store).revision, 'initial');
  });

  it('keeps damaged settings restricted until explicitly repaired', async (t) => {
    const { store, run } = setupCommand(t);
    store.setSetting('lark_direct_delegation', '{');
    assert.match((await run()).text, /损坏/);
    assert.equal((await run('default')).ok, false);
    assert.equal(store.getSetting('lark_direct_delegation'), '{');
    assert.equal(directDelegation(store).ownerOnly, true);
    assert.equal((await run('owner')).ok, true);
    assert.notEqual(directDelegation(store).revision, 'invalid');
    assert.equal(directDelegation(store).ownerOnly, true);
  });
});

describe('/worker slots text path', () => {
  function memoryStore() {
    const map = new Map();
    return { getSetting: (key) => map.get(`setting:${key}`) ?? null, setSetting: (key, value) => map.set(`setting:${key}`, String(value)) };
  }
  function workerSetup() {
    const settings = new WorkerSettings({ store: memoryStore(), config: {}, router: () => ({ runtime: 'codex' }) });
    let pumped = 0;
    const tasks = { slots: 3, reservedSlots: 1, pump: () => { pumped += 1; } };
    const run = (arg, event = OWNER_DM) => executeWorkerCommand({ name: 'worker', arg }, { event, connectors, tasks, settings });
    return { settings, tasks, run, pumped: () => pumped };
  }

  it('sets a slot count beyond the card dropdown through text and pumps queued work', async () => {
    const { settings, run, pumped } = workerSetup();
    const result = await run('slots 16');
    assert.equal(result.ok, true);
    assert.equal(settings.slotOverrides().slots, 16);
    assert.match(result.text, /常规 16/);
    assert.equal(pumped(), 1);
  });

  it('sets both counts and the full upper bound', async () => {
    const { settings, run } = workerSetup();
    const result = await run('slots 64 reserved 64');
    assert.equal(result.ok, true);
    assert.deepEqual(settings.slotOverrides(), { slots: 64, reservedSlots: 64 });
  });

  it('clears an override back to the instance default with default', async () => {
    const { settings, run } = workerSetup();
    await run('slots 16');
    const cleared = await run('slots default');
    assert.equal(cleared.ok, true);
    assert.equal(settings.slotOverrides().slots, null);
  });

  it('refuses values outside 1–64 / 0–64 and non-numbers', async () => {
    const { settings, run } = workerSetup();
    for (const arg of ['slots 65', 'slots 0', 'reserved 65', 'reserved -1', 'slots abc']) {
      const result = await run(arg);
      assert.equal(result.ok, false, arg);
      assert.match(result.text, /整数/);
    }
    assert.equal(settings.slotOverrides().slots, null);
  });

  it('shows usage for an unknown or incomplete argument', async () => {
    const { run } = workerSetup();
    for (const arg of ['foo 1', 'slots', 'reserved']) {
      const result = await run(arg);
      assert.equal(result.ok, false, arg);
      assert.match(result.text, /用法：\/worker/);
    }
  });

  it('stays in the owner direct chat', async () => {
    const { run } = workerSetup();
    const group = await run('slots 16', { chatType: 'group', senderType: 'user', senderId: 'ou_owner' });
    assert.equal(group.ok, false);
    const stranger = await run('slots 16', { chatType: 'p2p', senderType: 'user', senderId: 'ou_alice' });
    assert.equal(stranger.ok, false);
  });

  it('probes the model catalogue only for the owner card, never for a refused caller or the text path', async () => {
    const { settings, tasks } = workerSetup();
    let probes = 0;
    const snapshot = async () => { probes += 1; return { runtime: 'codex', model: '', effort: '' }; };
    const ask = (arg, event) => executeWorkerCommand({ name: 'worker', arg }, { event, connectors, tasks, settings, snapshot });
    assert.equal((await ask('', { chatType: 'group', senderType: 'user', senderId: 'ou_owner' })).ok, false);
    assert.equal((await ask('', { chatType: 'p2p', senderType: 'user', senderId: 'ou_alice' })).ok, false);
    assert.equal((await ask('slots 16', OWNER_DM)).ok, true);
    assert.equal(probes, 0, 'no probe before the owner check passes and the card is actually drawn');
    const cardTasks = { ...tasks, overview: () => ({ live: [], slots: { used: 0, of: 3, reserved: 0, reservedOf: 1 } }) };
    const card = await executeWorkerCommand({ name: 'worker', arg: '' }, { event: OWNER_DM, connectors, tasks: cardTasks, settings, snapshot });
    assert.equal(card.ok, true);
    assert.equal(probes, 1);
  });

  it('says so when the instance has no worker scheduler', async () => {
    const result = await executeWorkerCommand({ name: 'worker', arg: 'slots 16' }, { event: OWNER_DM, connectors, tasks: null, settings: null });
    assert.equal(result.ok, false);
    assert.match(result.text, /没有启用 workers 调度/);
  });
});
