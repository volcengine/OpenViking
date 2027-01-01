// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { h } from './dom.js';
import { t } from './i18n.js';

export function goalLane(goal) {
  if (goal.syncError) return 'attention';
  if (['proposed', 'open'].includes(goal.status)) return 'backlog';
  if (['active', 'handing_off'].includes(goal.status)) return 'active';
  return ['done', 'cancelled'].includes(goal.status) ? 'finished' : 'attention';
}

export function goalActions(goal) {
  if (goal.syncError) return ['retry', ...(['done', 'cancelled'].includes(goal.status) ? [] : ['cancel'])];
  return {
    proposed: ['start', 'approve', 'cancel'], open: ['start', 'cancel'],
    active: ['pause', 'cancel'], handing_off: ['pause', 'cancel'],
    paused: ['resume', 'cancel'], blocked: ['resume', 'cancel'],
    needs_user: ['answer', 'cancel'],
  }[goal.status] ?? [];
}

function label(goal) {
  if (goal.syncError) return t("同步受阻");
  if (goal.pending) return t("正在同步");
  if (goal.status === 'active') return goal.worker === 'running' ? t("执行中") : t("排队中");
  if (goal.status === 'handing_off') return goal.handoff?.status === 'restarting' ? t("重启交接中") : t("交接中");
  return {
    proposed: t("待确认建议"), open: t("待办"),
    paused: t("已暂停"), blocked: t("受阻"), needs_user: t("等待答复"),
    done: t("已完成"), cancelled: t("已取消"),
  }[goal.status];
}

function handoffStatusLabel(status) {
  return {
    awaiting_approval: t("等你确认"),
    pending_router: t("待交接"),
    dispatched: t("已交接给主对话"),
    executing: t("执行中"),
    restarting: t("正在重启，启动后自动核验"),
    succeeded: t("已完成"),
    failed: t("失败"),
    cancelled: t("已取消"),
  }[status] ?? status;
}

function explain(code) {
  return {
    goal_stale: t("目标已有更新。请刷新并核对最新进度后再操作。"),
    goal_conflict: t("OpenViking 文件已变动或被移除，未覆盖。请检查原文件后重试。"),
    goal_identity: t("OpenViking 身份或实例已变更，请检查连接配置。"),
    goal_storage: t("无法同步到 OpenViking，已停止自动推进。请检查连接后重试。"),
    goal_sensitive: t("请移除密钥、凭证或控制字符后再提交。"),
    invalid_goal: t("请填写目标或答复，轮数须为 1 到 50 的整数。"),
    goal_state: t("当前状态不支持此操作，请刷新后重试。"),
    worker_unavailable: t("当前 Worker 不可用，请检查实例设置。"),
    router_result_unknown: t("未收到操作结果。请先刷新确认，避免重复创建。"),
  }[code];
}

const buttons = () => ({
  start: t("开始推进"), approve: t("收入待办"),
  pause: t("暂停"), resume: t("继续推进"), answer: t("答复并继续"), answerHandoff: t("答复并交接"), cancel: t("取消目标"), retry: t("重试同步"),
});

// Keep the composer outside the polling region. Per-card edits retain their
// own revision so a stale answer cannot be applied to a different question.
export function goalView({ api, initial, alive, time, openTask, errorText, onUnauthorized }) {
  let data = initial;
  let version = 0;
  let busy = false;
  let polling = false;
  const alert = h('div', { class: 'banner bad', role: 'alert', hidden: true });
  const board = h('div', { class: 'goal-board' });
  const count = h('span', { class: 'num' });
  const expanded = new Set();
  const drafts = new Map();
  const composer = h('form', { class: 'goal-compose' });
  const rounds = h('input', { type: 'number', min: 1, max: 50, value: 5, required: true });
  const input = h('textarea', { id: 'goal-objective', rows: 2, maxlength: 3000, required: true,
    placeholder: t("例如，逐项修复导入失败的用例，直到回归测试全部通过。") });
  const create = h('button', { class: 'btn primary', type: 'submit' }, t("创建并推进"));
  const backlog = h('button', { class: 'btn', type: 'button', onclick: () => {
    if (!input.value.trim()) return input.focus();
    if (!rounds.reportValidity()) return;
    void change({ action: 'create', status: 'open', text: input.value.trim(), limit: Number(rounds.value) }, () => { input.value = ''; });
  } }, t("加入待办"));
  composer.append(h('label', { for: input.id }, t("目标和验收条件")), input,
    h('div', { class: 'goal-controls' },
      h('label', {}, t("每批最多"), rounds, t("轮")),
      h('span', { class: 'muted' }, t("每轮验证一步，等待答复、受阻或达到上限时停止。")),
      h('div', { class: 'goal-submit' }, backlog, create)));
  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!input.value.trim()) return input.focus();
    void change({ action: 'create', text: input.value.trim(), limit: Number(rounds.value) }, () => { input.value = ''; });
  });

  function fail(error) {
    if (error.status === 401) return onUnauthorized();
    alert.textContent = explain(error.code) ?? errorText(error);
    alert.hidden = false;
  }

  async function change(request, onSuccess) {
    if (busy || !alive() || !data.writable) return;
    const ticket = ++version;
    busy = true;
    alert.hidden = true;
    const controls = [...root.querySelectorAll('button, textarea, input')].filter((element) => !element.disabled);
    for (const control of controls) control.disabled = true;
    try {
      const { goal } = await api.changeGoal(request);
      if (!alive() || ticket !== version) return;
      onSuccess?.();
      data = { ...data, goals: [goal, ...data.goals.filter((item) => item.id !== goal.id)] };
      draw();
    } catch (error) {
      if (alive() && ticket === version) fail(error);
    } finally {
      busy = false;
      for (const control of controls) control.disabled = false;
    }
  }

  function actions(goal) {
    const controls = h('div', { class: 'goal-buttons' });
    const editor = h('form', { class: 'goal-edit', hidden: true });
    function select(action) {
      const request = { action, id: goal.id, revision: goal.revision };
      if (action === 'pause' || action === 'retry' || action === 'approve') return void change(request);
      const cancel = action === 'cancel';
      const answer = action === 'answer';
      const dismiss = cancel && goal.status === 'proposed';
      const limit = h('input', { type: 'number', min: 1, max: 50, value: goal.batch ?? 5, required: true });
      const text = h('textarea', { rows: 2, maxlength: 3000, required: answer,
        'aria-label': answer ? t("你的答复") : t("补充说明（可选）"),
        placeholder: answer ? t("你的答复") : t("补充说明（可选）") });
      const back = h('button', { class: 'btn small', type: 'button', onclick: () => {
        editor.hidden = true;
        controls.hidden = false;
        controls.querySelector('button')?.focus();
      } }, t("返回"));
      const submit = h('button', { class: `btn small ${cancel ? 'danger' : 'primary'}`, type: 'submit' },
        dismiss ? t("确认驳回") : cancel ? t("确认取消")
          : answer && goal.handoff?.status === 'awaiting_approval' ? buttons().answerHandoff : buttons()[action]);
      const fields = cancel ? [h('p', {}, dismiss ? t("驳回后此建议将移入已结束，不再推进。") : t("取消后将停止执行，保留历史，无法再恢复。"))]
        : [text, h('div', { class: 'goal-controls' }, h('label', {}, t("每批最多"), limit, t("轮")))];
      editor.replaceChildren(...fields, h('div', { class: 'goal-buttons' }, back, submit));
      editor.onsubmit = (event) => {
        event.preventDefault();
        const value = text.value.trim();
        if (answer && !value) return text.focus();
        if (!cancel) request.limit = Number(limit.value);
        void change(value ? { ...request, text: value } : request, () => {
          editor.hidden = true;
          drafts.delete(goal.id);
        });
      };
      editor.hidden = false;
      controls.hidden = true;
      (cancel ? back : text).focus();
    }
    for (const action of goalActions(goal)) {
      const primary = ['start', 'resume', 'answer', 'retry'].includes(action);
      const caption = action === 'cancel' && goal.status === 'proposed' ? t("驳回")
        : action === 'answer' && goal.handoff?.status === 'awaiting_approval' ? buttons().answerHandoff : buttons()[action];
      controls.append(h('button', { type: 'button', class: `btn small${primary ? ' primary' : ''}`,
        onclick: () => select(action) }, caption));
    }
    return [controls, editor];
  }

  function card(goal) {
    const draft = drafts.get(goal.id);
    const details = h('details', { open: expanded.has(goal.id) }, h('summary', {}, t("执行记录")),
      h('p', {}, goal.objective),
      goal.progress.length ? h('h4', {}, t("已验证的进展")) : null,
      goal.progress.map((value) => h('p', {}, value)),
      goal.decisions.length ? h('h4', {}, t("答复和补充说明")) : null,
      goal.decisions.map((value) => h('p', {}, value)),
      goal.artifacts?.length ? h('h4', {}, t("产出文件和链接")) : null,
      goal.artifacts?.map((value) => h('p', { class: 'mono' }, value)),
      goal.result ? [h('h4', {}, t("最终结果")), h('p', {}, goal.result)] : null,
      h('div', { class: 'goal-uri mono' }, goal.uri),
      h('button', { class: 'link', type: 'button', onclick: (event) => openTask(goal.id, event.currentTarget) }, t("查看 Worker 详情 ›")));
    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) expanded.add(goal.id); else expanded.delete(goal.id);
    });
    const text = goal.result || goal.progress.at(-1);
    const queued = ['proposed', 'open'].includes(goal.status);
    return h('article', { class: 'goal-card', 'data-goal': goal.id, 'data-revision': goal.revision, 'data-sync-error': goal.syncError ?? '' },
      h('div', { class: 'goal-meta' }, h('span', { class: 'mono' }, goal.id), h('span', { class: 'goal-label' }, label(goal)),
        h('time', { class: 'muted num', datetime: new Date(goal.updatedAt).toISOString() }, time(goal.updatedAt))),
      h('h3', {}, goal.title),
      goal.rationale ? h('p', { class: 'muted' }, goal.rationale) : null,
      goal.handoff ? h('div', { class: 'goal-handoff' },
        h('div', { class: 'goal-handoff-head' },
          h('strong', {}, goal.handoff.kind === 'restart' ? t("重启交接") : t("外部交接")),
          h('span', { class: 'muted' }, handoffStatusLabel(goal.handoff.status))),
        h('p', { class: 'mono' }, goal.handoff.target),
        goal.handoff.action ? h('p', {}, goal.handoff.action) : null,
        goal.handoff.outcome ? h('p', { class: 'muted' }, goal.handoff.outcome) : null) : null,
      goal.syncError ? h('p', { class: 'goal-warning' }, explain(goal.syncError)) : null,
      goal.question || goal.reason ? h('p', { class: 'goal-warning' }, goal.question || goal.reason) : null,
      text ? h('p', { class: 'goal-summary' }, text.length > 300 ? text.slice(0, 300) + '…' : text) : null,
      goal.next ? h('p', { class: 'goal-next' }, h('strong', {}, t("下一步")), ' ', goal.next) : null,
      queued ? h('div', { class: 'goal-budget' }, t("每批上限 {0} 轮", goal.batch ?? goal.until))
        : h('div', { class: 'goal-budget' }, h('progress', { value: goal.turns, max: goal.until,
          'aria-label': t("已用轮数") }), t("已用 {0} / {1} 轮", goal.turns, goal.until)),
      details,
      draft ? h('details', { class: 'goal-warning', open: true },
        h('summary', {}, t("目标已更新，之前的草稿未发送")), h('p', {}, draft),
        h('button', { class: 'btn small', type: 'button', onclick: (event) => {
          drafts.delete(goal.id);
          event.currentTarget.closest('details').remove();
        } }, t("丢弃草稿"))) : null,
      data.writable ? actions(goal) : null);
  }

  function draw() {
    // A refresh or a change to another card must not erase an answer.
    // Preserve the actual form only for the exact question it was editing.
    const editing = new Map();
    for (const editor of board.querySelectorAll('.goal-edit:not([hidden])')) {
      const node = editor.closest('[data-goal]');
      const goal = data.goals.find((item) => item.id === node.dataset.goal);
      if (!goal || !data.writable) continue;
      if ((node.dataset.syncError || '') === (goal.syncError ?? '') && node.dataset.revision === String(goal.revision)) editing.set(goal.id, node);
      else {
        const text = editor.querySelector('textarea')?.value;
        if (text?.trim()) drafts.set(goal.id, text);
      }
    }
    count.textContent = t("{0} 个目标", data.goals.length);
    const lanes = [
      ['backlog', t("待办"), t("暂无待办或建议目标")],
      ['active', t("推进中"), t("暂无正在推进的目标")],
      ['attention', t("待处理"), t("暂无需要你处理的目标")],
      ['finished', t("已结束"), t("完成或取消的目标会显示在这里")],
    ];
    board.replaceChildren(...lanes.map(([key, title, empty]) => {
      const goals = data.goals.filter((goal) => goalLane(goal) === key);
      if (key === 'backlog') goals.sort((a, b) => Number(b.status === 'proposed') - Number(a.status === 'proposed'));
      return h('section', { class: `goal-lane goal-${key}` },
        h('h2', {}, h('span', { class: 'goal-dot' }), title, h('span', { class: 'num' }, goals.length)),
        goals.length ? goals.map((goal) => editing.get(goal.id) ?? card(goal)) : h('p', { class: 'goal-empty muted' }, empty));
    }));
  }

  const root = h('div', { class: 'goal-page' }, alert,
    !initial.enabled ? h('div', { class: 'note-box' }, t("目标功能需要启用 Workers 调度和 OpenViking 工具。"))
      : [initial.writable ? composer : h('div', { class: 'note-box' }, t("当前为只读模式。请通过 ovsa console auth 配置 API Key，或在主人私聊中发送 /tasks。")), board]);
  draw();

  const editing = () => Boolean(board.querySelector('.goal-edit:not([hidden])'));
  async function refresh(manual = false) {
    if (!alive() || busy || polling || (!manual && (document.hidden || editing() || board.contains(document.activeElement)))) return;
    const ticket = ++version;
    polling = true;
    try {
      const next = await api.goals();
      if (!alive() || ticket !== version || busy || (!manual && (editing() || board.contains(document.activeElement)))) return;
      if (manual) alert.hidden = true;
      if (manual || JSON.stringify(next.goals) !== JSON.stringify(data.goals)) {
        data = next;
        draw();
      }
    } catch (error) {
      if (alive() && ticket === version) fail(error);
    } finally { polling = false; }
  }
  return { root, count, refresh };
}
