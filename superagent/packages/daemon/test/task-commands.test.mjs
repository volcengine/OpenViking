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
import { executeTasksCommand, refreshesCard, taskStatusLine } from '../src/task-commands.mjs';
import { executeCommand, helpText, parseCommand } from '../src/commands.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const OWNER_DM = { chatType: 'p2p', senderType: 'user', senderId: 'ou_owner' };
const connectors = { isOwner: (event) => event.senderId === 'ou_owner' };

function setup(t, { now = Date.now, ...options } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'task-commands-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, message_id TEXT);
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
  const tasks = new TaskManager({ db, config: { workspace }, executor, inbox, now, lineFor: (row) => `[chat=${row.chat_id} event=${row.event_id}] ${row.content}`, ...options });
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

  it('sets queued priority in the owner DM and shows it in both views', (t) => {
    const { tasks, row, run } = setup(t, { slots: 1, reservedSlots: 0 });
    tasks.create({ rows: [row()], title: 'Running', runtime: 'pi' });
    tasks.create({ rows: [row()], title: 'Queued', runtime: 'pi' });
    assert.match(run('t2').text, /优先级 normal/);
    const raised = run('priority t2 high');
    assert.equal(raised.ok, true);
    assert.match(raised.text, /t2.*high/);
    const overview = run('');
    assert.match(overview.text, /t2 .*优先级 high/);
    const table = overview.card.body.elements.find((element) => element.tag === 'table');
    assert.match(table.rows.find((entry) => entry.id === 't2').title, /优先级 high/);
    const detail = run('t2');
    assert.match(detail.text, /状态：排队 .*优先级 high/);
    const facts = detail.card.body.elements.find((element) => element.tag === 'table');
    assert.match(facts.rows.find((entry) => entry.key === '状态').value, /排队 .*优先级 high/);
    assert.equal(run('priority t2 normal').ok, true);
    assert.match(run('t2').text, /优先级 normal/);
    assert.doesNotMatch(run('t1').text, /优先级/);
  });

  it('reports invalid priority commands, unknown tasks and tasks outside the queue', async (t) => {
    const { tasks, turns, row, run } = setup(t, { slots: 1, reservedSlots: 0 });
    tasks.create({ rows: [row()], title: 'Waiting for a reply', runtime: 'pi' });
    tasks.report('t1', { state: 'needs_user', question: 'Which one?' });
    turns[0].finish();
    await settle();
    tasks.create({ rows: [row()], title: 'Done', runtime: 'pi' });
    turns[1].finish();
    await settle();
    tasks.create({ rows: [row()], title: 'Running', runtime: 'pi' });
    tasks.create({ rows: [row()], title: 'Queued', runtime: 'pi' });
    tasks.create({ rows: [row()], title: 'Stopped', runtime: 'pi' });
    tasks.stop('t5');

    for (const arg of ['priority', 'priority t4', 'priority t4 high extra', 'priority 4 high', 'priority t4 urgent']) {
      const outcome = run(arg);
      assert.equal(outcome.ok, false, arg);
      assert.match(outcome.text, /^用法：.*\/tasks priority <编号> <normal\|high>/);
    }
    assert.deepEqual(run('priority t99 high'), { ok: false, text: '没有任务 t99。' });
    for (const id of ['t1', 't2', 't3', 't5']) {
      const outcome = run(`priority ${id} high`);
      assert.equal(outcome.ok, false, id);
      assert.match(outcome.text, /^仅可调整排队任务/);
    }
    assert.match(run('t4').text, /优先级 normal/);
  });

  it('reports a failed SQLite write and dispatches using the saved priority', async (t) => {
    const { tasks, turns, row, run, db } = setup(t, { slots: 1, reservedSlots: 0 });
    for (const title of ['Running', 'Normal', 'High']) tasks.create({ rows: [row()], title, runtime: 'pi' });
    assert.equal(run('priority t3 high').ok, true);
    db.exec(`CREATE TRIGGER reject_priority BEFORE UPDATE OF priority ON tasks WHEN OLD.id = 't3'
      BEGIN SELECT RAISE(ABORT, 'injected priority failure'); END;`);
    const line = '/tasks priority t3 normal';
    const daemon = {
      tasks, connectors, runtimesAvailableHere: () => null, recordSystemActivity() {},
    };
    const outcome = await PersonalAgentDaemon.prototype.runCommand.call(daemon, parseCommand(line), OWNER_DM, null, line);
    assert.equal(outcome.ok, false);
    assert.match(outcome.text, /^命令执行失败：.*injected priority failure/);
    assert.match(run('t3').text, /优先级 high/);
    turns[0].finish();
    await settle();
    assert.deepEqual(turns.map((turn) => turn.task.id), ['t1', 't3']);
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
    const tables = () => run('').card.body.elements.filter((element) => element.tag === 'table');
    const [live, ended] = tables();
    assert.deepEqual(live.columns.map((column) => column.display_name), ['编号', '状态', '时长', '运行时间段', '任务', '请求人', '位置']);
    assert.deepEqual(ended.columns.map((column) => column.display_name), ['编号', '状态', '时长', '运行时间段', '任务', '请求人', '位置', '结果']);
    const rowOf = (table, id) => table.rows.find((row) => row.id === id);
    assert.equal(rowOf(ended, 't2').elapsed, '3 小时 30 分', 'its length, not how long ago it ended');
    assert.equal(rowOf(ended, 't2').span, '11-24 22:00 → 11-25 01:30');
    assert.equal(rowOf(live, 't3').elapsed, '25 分钟');
    assert.equal(rowOf(live, 't3').span, '11-25 01:30 → 进行中');
    assert.equal(rowOf(ended, 't1').span, '2025-11-23 22:00 → 2026-11-23 23:00', 'a year apart shows the years');
    // A new round is measured from when it was asked, not from the task's age.
    at = new Date(2026, 10, 25, 10, 0, 0).getTime();
    tasks.route('t2', [row({ content: '再改一下' })], 'owner');
    await settle();
    tasks.report('t2', { state: 'done', draft: '改好了' });
    at += 5 * 60_000;
    turns.at(-1).finish({ text: '' });
    await settle();
    const again = rowOf(tables().at(-1), 't2');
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
    const [row1] = elements(overview).filter((element) => element.tag === 'column_set');
    assert.deepEqual(row1.columns.map((column) => column.elements[0].tag), ['select_static', 'button'], 'the dropdown and the button side by side');
    assert.match(footer(overview), /^更新于 09:05:07 · \/tasks <编号> 查看详情/);

    const live = run('t1').card;
    assert.deepEqual(button(live).behaviors, [{ type: 'callback', value: { superagent_command: '/tasks', arg: 't1', refresh: true } }]);
    assert.match(footer(live), /^更新于 09:05:07 · \/tasks stop t1 \[原因\] 停止任务 · \/tasks 查看全部任务$/);
    assert.equal(button(run('t2').card).behaviors[0].value.arg, 't2', 'an ended task refreshes too');
    assert.match(footer(run('t2').card), /^更新于 09:05:07 · \/tasks 查看全部任务$/);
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
    assert.match(helpText({}), /\/tasks priority <编号> <normal\|high>/);
    assert.doesNotMatch(helpText({}, { publicView: true }), /priority/);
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
    assert.match(listed.card.header.subtitle.content, /worker 槽位/);
    assert.ok(listed.card.body.elements.some((element) => element.tag === 'table'));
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
    const { tasks, row, run } = setup(t, { slots: 1, reservedSlots: 0 });
    tasks.create({ rows: [row({ content: '本群任务' })], title: '本群的任务', requester: 'Alice', runtime: 'pi' });
    tasks.create({ rows: [row()], title: '本群的排队任务', runtime: 'pi' });
    for (const arg of ['t1', 'stop t1', 'stop t1 不需要了']) {
      const refused = await ask(tasks, GROUP, arg);
      assert.equal(refused.ok, false, arg);
      assert.match(refused.text, /停止任务请在私聊里用/);
    }
    assert.equal(tasks.isLive(tasks.get('t1')), true);
    const arg = 'priority t2 high';
    const group = await ask(tasks, { ...GROUP, senderId: OWNER_DM.senderId }, arg);
    assert.equal(group.ok, false);
    assert.match(group.text, /调整优先级也仅限 owner 私聊/);
    const nonOwner = executeTasksCommand({ name: 'tasks', arg }, { event: { ...OWNER_DM, senderId: 'ou_alice' }, connectors, tasks });
    assert.equal(nonOwner.ok, false);
    assert.match(nonOwner.text, /^仅限已绑定的 owner/);
    assert.match(run('t2').text, /优先级 normal/);
    assert.equal(run(arg).ok, true);
    assert.match((await ask(tasks, GROUP, 't2', 'task')).text, /优先级 high/);
    assert.equal((await ask(tasks, { ...GROUP, chatId: 'oc_other' }, 't2', 'task')).ok, false);
  });

  it('says so when the instance has no worker scheduler', async (t) => {
    assert.match((await ask(null, GROUP)).text, /^这个实例没有启用后台任务。$/);
  });
});
