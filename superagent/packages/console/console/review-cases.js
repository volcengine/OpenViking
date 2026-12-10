// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { language, localized, t } from './i18n.js';
import { inputSections, routerInputView } from './router-input.js';
import { timelineScroll } from './timeline-scroll.js';

const decisions = localized(() => ({
  create: t("新建 Worker"), route: t("交给已有任务"), reopen: t("给已有任务开启新一轮"),
  silent: t("不回复"), delivered: t("已决定发送"), missing: t("缺少决策"),
  unsettled: t("未找到处理结果"),
}));
const roundEndLabels = localized(() => ({
  done: t("Worker 本轮完成"), blocked: t("Worker 本轮受阻"), failed: t("Worker 本轮失败"),
  dropped: t("Worker 判定无需处理"), stopped: t("本轮已停止"),
}));
function routingLabel(target, seq) {
  if (target.relation !== 'route') return decisions[target.relation] || t("关联 Worker");
  const inputs = target.inputs.filter((input) => input.seq === seq);
  if (inputs.some((input) => input.role === 'owner')) return t("交给已有任务处理");
  if (inputs.length && inputs.every((input) => input.role === 'context')) return t("给已有任务补充背景");
  return t("关联已有任务");
}
const reportStates = localized(() => ({
  progress: t("进展报告"), done: t("完成报告"), needs_user: t("需要用户补充"), blocked: t("受阻"), dropped: t("Worker 判定无需处理"), failed: t("失败"),
}));
const reportActions = localized(() => ({
  stay_silent: t("Router 决定不转发报告"), unrelayed: t("Router 未转发结果"), handed_back: t("本轮输入已全部退回"),
  reply_message: t("已登记回复"), send_message: t("已决定发送"), notify_owner: t("已登记通知负责人"),
}));
const sentMessageLabels = localized(() => ({
  'message.reply': t("回复已发送"), 'message.send': t("消息已发送"),
}));
const labels = localized(() => [['reasonable',t("合理")],['unreasonable',t("不合理")],['insufficient',t("证据不足")]]);
const instant = (value) => value ? new Date(value).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', {hour12:false}) : '—';
const clockTime = (value) => new Date(value).toLocaleTimeString(language === 'zh' ? 'zh-CN' : 'en', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const outboundStates = localized(() => ({
  SENT: t("执行成功"), FAILED: t("执行失败"), PENDING: t("待处理"), UNCERTAIN: t("结果未知"),
}));
const outboundActions = localized(() => ({
  'message.send': t("发送消息"), 'message.reply': t("回复消息"), 'message.react': t("表情"),
  'message.retract': t("撤回"), 'message.reaction.delete': t("移除表情"),
}));
const toolStates = localized(() => ({
  COMPLETED: t("工具已返回"), FAILED: t("工具执行失败"), ERROR: t("工具执行失败"),
}));
// A steered turn can finish a tool under a newer inbound sequence. The tool ID
// pairs the two records. Only explicit message arguments attribute extra calls.
export function reviewToolTrace(rows, anchor, direct) {
  const calls = new Map();
  const pending = new Map();
  let thinking = null;
  for (const row of rows) {
    if (!row.kind.startsWith('agent.')) continue;
    const { toolName, toolId } = row.detail;
    const tool = String(toolName ?? '').split('__').at(-1);
    const key = JSON.stringify([tool, toolId]);
    if (row.kind === 'agent.turn_started' || row.kind === 'agent.turn_completed') pending.clear();
    if (row.kind === 'agent.tool_called') {
      if (toolId) pending.delete(key);
      let args;
      try { args = typeof row.detail.input === 'string' ? JSON.parse(row.detail.input) : row.detail.input; } catch {}
      const targeted = Boolean(anchor.eventId) && (args?.decision_id === anchor.eventId ||
        (Array.isArray(args?.trigger_ids) && args.trigger_ids.includes(anchor.eventId)));
      const other = !targeted && (args?.decision_id || args?.trigger_ids?.length);
      const original = direct.get(row.id);
      if (!other && (original || targeted) && tool) {
        const call = original ?? { id: row.id, at: row.at, tool, toolId };
        const entry = { call, thinking };
        calls.set(call.id, entry);
        if (toolId) pending.set(key, entry);
      } else if (original && other) calls.set(row.id, null);
    } else if (['agent.tool_completed', 'agent.tool'].includes(row.kind) && toolId) {
      const entry = pending.get(key);
      if (entry) entry.receipt = { id: row.id, at: row.at, status: row.status };
      pending.delete(key);
    }
    // A model input, another call or a turn boundary breaks adjacency.
    thinking = row.kind === 'agent.thinking' && (row.detail.thinking || row.summary) ? row.id : null;
  }
  return calls;
}

export function filteredReactionHint(record, source = record?.source) {
  if (source !== 'lark' || record?.messageType !== 'reaction' || record.filterReason !== 'unsupported_message_type') return null;
  return t("表情未交给 Router。飞书接入层会检查表情是否针对机器人在该会话或话题中的最新回复。");
}

export function previousReactionTarget(result, previous) {
  const id = result.anchor.parentId;
  if (!id || !previous?.scope.chatId || result.scope.connector !== previous.scope.connector ||
      result.scope.source !== previous.scope.source) return null;
  return [previous.anchor, ...(previous.localContext?.entries ?? [])].find((record) =>
    record.source === 'connector_events' && record.senderType === 'user' && record.messageType !== 'reaction' &&
    record.seq < result.anchor.seq && record.messageId === id)?.seq ?? null;
}

export function reviewLookup(h, select, value = '') {
  const form = h('form', { class: 'panel trace-browser-card trace-browser-actions review-lookup' });
  const input = h('input', {
    class: 'trace-browser-search', 'aria-label': t("任务 ID 或输入序号"),
    placeholder: t("输入序号或任务 ID"), value,
  });
  const invalid = h('span', { role: 'alert', class: 'muted' });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const target = input.value.trim().replace(/^#(?=\d)/, '');
    if (/^t\d{1,6}$/.test(target)) select('task', target);
    else if (/^[1-9]\d{0,15}$/.test(target)) select('seq', target);
    else invalid.textContent = t("请输入任务 ID 或正整数输入序号。");
  });
  form.append(input, h('button', { type:'submit', class:'btn small primary' }, t("查看会话")), invalid);
  return form;
}

export function createReviewCasePage({ h, errorText, select, channelLabel, createSelect }) {
  return function reviewPage({ identity, instance, sourceId, alive, scopeLabel, topicLabel, senderLabel, onLabelChange, onLoad }) {
    const initial = identity?.value && (identity.kind === 'seq' ? { seq: identity.value }
      : identity.kind === 'task' ? { task: identity.value, round: identity.round } : null);
    const root = h('div', { class: 'trace-browser review-case' });
    const pane = h('div', { class: 'trace-browser-body' });
    const card = (label, ...content) => h('section', { class: 'panel trace-browser-card' }, h('h2', {}, label), content);
    const note = (text) => h('p', { class: 'muted' }, text);
    const button = (text, fn, attrs = {}) => h('button', { type: 'button', class: 'btn small', onclick: fn, ...attrs }, text);
    const chip = (text) => h('span', { class: 'chip' }, text);
    const detail = (name, value) => value?.text ? h('details', { class: 'review-disclosure' },
      h('summary', {}, name, value.clipped ? t(" · 有截断") : ''), h('pre', {}, value.text)) : null;
    const link = (label, href) => h('a', { class: 'link', href }, label);
    root.append(pane);

    let previousTarget;
    let view = 'before';
    let current;
    let traceRequest;
    let toolTrace;
    let traceError;
    const drafts = new Map();
    let phase = 'before';
    let offsets = [0];
    let generation = 0;
    let pending = false;
    let lastContext = null;
    let lastDrawnContext;
    let contextRows = [];
    const contextFeed = h('ol', { class: 'trace-browser-timeline review-context-timeline' });
    const contextScroll = timelineScroll(contextFeed, { loadOlder: () => {
      if (phase === 'before' && !pending && lastContext?.nextOffset != null) {
        offsets.push(lastContext.nextOffset);
        load();
      }
    } });

    function fields(id) {
      try { return JSON.parse(localStorage.getItem('vika-review:' + id)) ?? {}; } catch { return {}; }
    }

    function referenceLine(record) {
      const ref = record.seq != null ? t("输入 #") + record.seq
        : record.id != null ? record.source + ' #' + record.id : record.messageId;
      const speaker = record.source === 'outbox' ? t("Vika 外发") : record.sender || record.senderId || record.senderType || t("发言者未知");
      return h('div', { class: 'review-message-line' }, h('strong', {}, speaker),
        h('time', {}, instant(record.knownAt || record.at)), ref && metaCode(ref),
        record.filterReason && chip(record.filterReason), record.listen === 'held' && chip(t("监听暂留")),
        record.status && record.source === 'outbox' && chip(record.status));
    }
    function metaCode(text) { return h('code', { class: 'muted' }, text); }
    function messages(entries) {
      return h('ol', { class: 'trace-browser-timeline' }, entries.map((record) =>
        h('li', { class: record.source === 'outbox' ? 'review-context-bot' : null, 'data-timeline-key': record.source + ':' + (record.seq ?? record.id ?? record.messageId) }, referenceLine(record), h('p', {}, record.content?.text || t("无文本正文")),
          record.content?.clipped && note(t("显示内容已截断")))));
    }
    function steps(entries) {
      const kind = { 'agent.turn_started':t("回合输入"), 'agent.steered':t("追加输入"), 'agent.tool_called':t("调用工具"),
        'agent.tool_completed':t("工具返回"), 'agent.tool':t("工具返回"), 'task.handed_back':t("Worker 退回消息"),
        'memory.attached':t("附加记忆") };
      return h('ol', { class: 'trace-browser-timeline' }, entries.map((record) =>
        h('li', {}, h('div', { class: 'trace-browser-actions' }, chip(kind[record.kind] || record.kind), metaCode(t("活动 #") + record.id),
          chip(instant(record.at)), record.tool && chip(record.tool), record.status && chip(record.status)),
          record.memoryMarkers?.preferences && chip(t("输入片段含偏好块")),
          record.memoryMarkers?.recall && chip(t("输入片段含自动召回块")),
          record.summary?.text && h('p', {}, record.summary.text),
          record.input?.text && ['agent.turn_started', 'agent.steered'].includes(record.kind)
            ? h('details', { class: 'review-disclosure prompt-entry' }, h('summary', {}, t("模型输入"), record.input.clipped && (' · ' + t("仅显示留存的部分正文。"))),
              routerInputView(h, inputSections(record.input.text), record.input.text))
            : detail(t("记录的输入"), record.input),
          detail(t("记录的工具返回"), record.output))));
    }

    function workerContext(observed) {
      const prompts = observed.filter((record) => ['agent.turn_started', 'agent.steered'].includes(record.kind));
      const hints = prompts.flatMap((record) =>
        (record.input?.text || '').split(/\r?\n/).flatMap((line) => {
          const match = /^\[daemon tasks\] near this input: (.+)$/.exec(line);
          return match ? [
            h('li', {}, h('div', { class: 'review-message-line' }, h('strong', {}, t("随消息附带的任务线索")),
              h('time', {}, instant(record.at))), h('p', {}, match[1])),
          ] : [];
        }));
      const lookups = observed.filter((record) => record.tool === 'task_list' && record.output?.text);
      return card(t("决策前的 Worker 任务"),
        hints.length > 0 && h('ol', { class: 'trace-browser-timeline' }, hints),
        lookups.length > 0 && steps(lookups),
        !hints.length && !lookups.length && note(t("留存的输入和工具返回里没有找到 Worker 任务信息。")));
    }
    function reviewContext(result) {
      const context = result.localContext;
      const previous = contextScroll.capture();
      const prepend = phase === 'before' && lastContext?.caseId === result.caseId &&
        lastContext.phase === phase && context.offset > lastContext.offset;
      lastContext = { ...context, caseId: result.caseId };
      const samePage = lastDrawnContext === context;
      lastDrawnContext = context;
      if (!samePage) contextRows = prepend ? [...context.entries, ...contextRows] : context.entries;
      const list = messages(contextRows);
      contextFeed.replaceChildren(...(contextRows.length ? Array.from(list.children) : [h('li', { class: 'muted' }, t("当前范围没有可展示的消息。"))]));
      requestAnimationFrame(() => {
        if (!alive() || !contextFeed.isConnected || lastContext?.offset !== context.offset || lastContext?.phase !== context.phase) return;
        if (prepend) contextScroll.restore(previous, { prepend: true });
        else contextScroll.latest();
      });
      return card(phase === 'before' ? t("决策前的会话记录") : t("决策及后续的会话记录"),
        note(result.scope.kind === 'event' ? t("这条输入没有关联 IM 会话。")
          : (result.scope.kind === 'thread' ? t("同一话题") : t("同一会话")) + t("中实例留存的消息和送达记录，按实例收到或送达的时间排序。")),
        h('div', {class:'trace-browser-actions'},
          phase === 'after' && button(t("上一页"), () => { if (!pending) { offsets.pop(); load(); } }, {disabled:offsets.length<2}),
          button(phase==='before' ? t("更早记录") : t("更晚记录"), () => {
            if (!pending) { offsets.push(context.nextOffset); load(); }
          }, {class:'btn small history-action' + (phase === 'after' ? ' later' : ''), disabled:context.nextOffset==null})),
        contextFeed);
    }

    function workerRounds(result) {
      return h('details', { class: 'review-extra' },
        h('summary', {}, t("关联 Worker 轮次")),
        note(t("这里展示整个任务轮次的输入和报告。带输入序号的记录可与当前消息核对。")),
        result.targets.map((target) => h('details', {class:'review-disclosure',open:target.id===result.selectedTask?.id && target.round===result.selectedTask?.round},
          h('summary', {}, target.id + t(" · 第 ") + target.round + t(" 轮 · ") + target.title),
          h('div', {class:'trace-browser-actions'}, chip(routingLabel(target, result.anchor.seq)), target.runtime && chip(target.runtime),
            chip(instant(target.at)), target.outcome && chip(target.outcome === 'handed_back' ? t("本轮输入已全部退回") : roundEndLabels[target.outcome] || target.outcome)),
          detail(t("任务当前保存的路由备注"), target.routingNote), detail(t("任务当前保存的记忆线索"), target.memoryLeads),
          h('h3', {}, t("该轮的任务输入记录")),
          h('ul', {}, target.inputs.map((item) => h('li', {}, metaCode('task_inputs #' + item.id), ' · ' + ({ owner: t("需处理的消息"), context: t("背景资料") }[item.role] || item.role),
            item.seq != null && t(" · 输入 #") + item.seq, item.seenAt && t(" · 已进入 Worker 输入"),
            item.deliveredAt && t(" · 本轮已确认处理该输入"),
            item.handedBackAt && t(" · 已退回"), detail(t("输入正文"), item.content)))),
          h('h3', {}, t("该轮报告与交付")),
          target.reports.length ? h('ol', {class:'trace-browser-timeline'}, target.reports.map((item) => h('li', {},
            chip(item.state === 'dropped' && target.outcome === 'handed_back' ? t("退回后结束本轮") : reportStates[item.state] || item.state), ' ', metaCode('task_reports #' + item.id), ' ', note(instant(item.at)),
            item.relayedAt && chip(t("报告已进入 Router 收件箱")), item.settledBy && chip(reportActions[item.settledBy] || item.settledBy),
            item.outboxId && chip('outbox #' + item.outboxId), item.deliveryStatus && chip(t("外发 · {0}", outboundStates[item.deliveryStatus] || item.deliveryStatus)),
            detail(t("报告摘要"), item.summary), detail(t("答复草稿"), item.draft), detail(t("向用户提问"), item.question)))) : note(t("没有观测到该轮报告。")))),
        result.workerExcerpt && h('details', {class:'review-disclosure'}, h('summary', {}, t("原生 Worker 会话片段")),
          note(t("这是任务当前可读会话的尾部，可能包含其他轮次。状态 ") + result.workerExcerpt.state),
          h('ol', {class:'trace-browser-timeline'}, result.workerExcerpt.entries.map((entry) =>
            h('li', {}, chip(entry.role), detail(t("片段"), entry.content))))));
    }

    function annotation(result) {
      const id = sourceId + ':' + result.caseId + ':' + result.anchor.eventId;
      const key = 'vika-review:' + id;
      const values = drafts.get(id) ?? fields(id);
      drafts.set(id, values);
      const feedback = note(Object.values(values).some(Boolean) ? t("当前浏览器已有标注。") : t("标注保存在当前浏览器。"));
      const change = (name, value) => {
        const wasMarked = Object.values(values).some(Boolean);
        values[name] = value;
        try {
          localStorage.setItem(key, JSON.stringify(values));
          feedback.textContent = t("已保存到当前浏览器。");
          if (wasMarked !== Object.values(values).some(Boolean)) onLabelChange?.();
        }
        catch { feedback.textContent = t("浏览器无法保存，仍可导出当前标注。"); }
      };
      const options = (name, label) => h('fieldset', {class:'review-choices'}, h('legend', {}, label), labels.map(([value,title]) =>
        h('label', {}, h('input', {type:'radio', name:id+name, value, checked: values[name]===value,
          onchange: () => change(name,value)}), ' ', title)));
      function save(includeResults) {
        const payload = {
          version: 1, caseId: result.caseId, source: sourceId,
          modelInput: {
            status:'review_only', cutoff:result.decisionPoint.ts, anchor:result.anchor,
            observedRuntimeExcerpts:result.router.observed, coverage:result.coverage,
          },
        };
        if (includeResults) {
          payload.review = {
            labels: values, decisionPoint:result.decisionPoint, scope: result.scope,
            localContextPage:result.localContext, displayedContext: { phase:result.localContext.phase, entries: lastDrawnContext === result.localContext ? contextRows : result.localContext.entries },
            actionEvidence:result.router.actionEvidence, sideEffects:result.router.sideEffects, memory:result.router.memory,
            targets:result.targets, workerExcerpt:result.workerExcerpt,
          };
        }
        const url = URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}));
        const a = h('a', {href:url, download:'vika-review-'+result.anchor.seq+(includeResults?'-review':'-input')+'.json'});
        root.append(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url),2000);
      }
      return card(t("记录你的判断"),
        options('decision', t("Router 的决策是否合理")),
        h('div', { class: 'review-boundary' }, t("期望的 Router 动作 "), createSelect({
          label: t("期望的 Router 动作 "), className: 'select-sm select-up', value: values.expectedAction || '',
          options: [['', t("未选择")], ['reply', t("直接回复")], ['wait', t("等待更多信息")], ['silent', t("不回复")],
            ['create', decisions.create], ['route', decisions.route], ['reopen', decisions.reopen],
            ['other', t("其他（写入依据）")]],
          onChange: (value) => change('expectedAction', value),
        }).el),
        (result.targets.length > 0 || values.delegation) && options('delegation', t("Worker 的选择与任务范围是否合理")),
        h('textarea', {class:'trace-browser-search', rows:'3', 'aria-label':t("判定依据记录"),
          placeholder:t("写下依据、未观察到的条件或替代动作"), oninput:(event)=>change('note',event.target.value)}, values.note ?? ''),
        feedback,
        h('div',{class:'trace-browser-actions'},button(t("导出已记录输入"),()=>save(false)),button(t("导出审阅包"),()=>save(true))),
        note(t("审阅包保存当前展示的上下文和分页位置。输入只包含现有证据，仍需补齐历史上下文才能精确复放。")));
    }

    const views = [['before', t("Router 看到了什么")], ['after', t("执行与后续")], ['verdict', t("人工评审")]];
    function chooseView(id) {
      if (view === id) return;
      view = id;
      if (id !== 'verdict' && phase !== id) {
        phase = id;
        offsets = [0];
        load();
      } else if (!pending) draw(current);
    }

    function actionLabel(result) {
      const point = result.decisionPoint;
      if (point.tool?.tool) {
        const tools = { stay_silent:t("不回复"), reply_message:t("回复消息"), send_message:t("发送消息"),
          notify_owner:t("通知负责人"), task_create:t("新建 Worker"), task_route:decisions[point.selected] || t("路由到 Worker") };
        return tools[point.tool.tool] || point.tool.tool;
      }
      if (point.selected === 'unsettled') {
        if (result.router.actionEvidence.some((step) => step.kind === 'agent.decision_missing')) return t("有缺失决策记录");
        if (result.anchor.listen === 'held' && !result.router.observed.length) return t("监听暂留，未见决策");
      }
      return decisions[point.selected] || point.selected;
    }

    function executionEvents(result, expanded) {
      const { anchor, decisionPoint: point, router, targets } = result;
      const events = [{ at: anchor.knownAt || anchor.at, label: anchor.knownAt ? t("实例收到消息") : t("消息创建") }];
      const add = (at, label, note, tone, body) => events.push({ at, label, note, tone, body });
      const handbacks = router.actionEvidence.filter((event) =>
        event.kind === 'task.handed_back' && event.inboundSeq === anchor.seq);
      const handbackReason = (event) => expanded && event?.summary?.text &&
        h('p', {}, event.summary.text.replace(/^t\d+ handed back \d+:\s*/, ''));
      const usedHandbacks = new Set();
      const reportTasks = new Map();
      for (const target of targets) {
        const task = t("{0} · 第 {1} 轮", target.id, target.round);
        add(target.at, t("Router · {0}", routingLabel(target, anchor.seq)), task, 'router',
          expanded && target.title && h('p', {}, t("任务标题「{0}」", target.title)));
        const inputs = target.inputs.filter((input) => input.seq === anchor.seq);
        const returned = inputs.filter((input) => input.handedBackAt);
        const taskHandbacks = handbacks.filter((event) =>
          event.task === target.id && (event.round == null || event.round === target.round));
        const [handback] = taskHandbacks.length === 1 && returned.length === 1 &&
          targets.filter((item) => item.id === target.id).length === 1 ? taskHandbacks : [];
        if (handback) usedHandbacks.add(handback.id);
        for (const input of inputs) {
          if (input.seenAt) add(input.seenAt, t("本条消息进入 Worker 输入"), task);
          if (input.handedBackAt) add(input.handedBackAt, t("Worker 退回消息"), task, 'warn',
            handbackReason(handback));
        }
        const roundEnd = roundEndLabels[target.outcome];
        if (target.endedAt && roundEnd) {
          const tone = ['done', 'dropped'].includes(target.outcome) ? undefined : 'warn';
          add(target.endedAt, roundEnd, task, tone);
        }
        for (const report of target.reports) {
          if (report.outboxId == null) continue;
          if (!reportTasks.has(report.outboxId)) reportTasks.set(report.outboxId, new Set());
          reportTasks.get(report.outboxId).add(task);
        }
      }
      for (const handback of handbacks) {
        if (!usedHandbacks.has(handback.id)) add(handback.at, t("Worker 退回消息"), handback.task, 'warn',
          handbackReason(handback));
      }
      if (expanded) {
        const direct = new Map(router.actionEvidence.filter((event) => event.kind === 'agent.tool_called' && event.tool)
          .map((event) => [event.id, event]));
        const calls = new Map([...direct].map(([id, call]) => [id, { call }]));
        for (const [id, entry] of toolTrace ?? []) {
          if (entry) calls.set(id, entry);
          else calls.delete(id);
        }
        for (const { call, receipt, thinking } of calls.values()) {
          const recorded = call.toolId && router.actionEvidence.find((entry) =>
            entry.toolId === call.toolId && entry.turnId === call.turnId && entry.tool === call.tool &&
            entry.id > call.id && ['agent.tool', 'agent.tool_completed'].includes(entry.kind));
          const paired = recorded && (!receipt || receipt.id === recorded.id) ? recorded : receipt;
          add(call.at, t("Router 调用 {0}", call.tool), t("活动 #") + call.id, 'router',
            toolExecution(call, paired, thinking, anchor.seq));
        }
      } else if (point.tool && !(targets.length && ['task_route', 'task_create'].includes(point.tool.tool))
        && !(point.tool.tool === 'stay_silent' && point.ledger?.outcome === 'silent')) {
        add(point.tool.at, t("Router · {0}", actionLabel(result)), null, 'router');
      }
      if (point.ledger) {
        const { at, outcome, coveredBy } = point.ledger;
        // Routing also records a silent ledger outcome. The task row already describes that decision.
        if (coveredBy && outcome === 'delivered') add(at, t("Router 登记合并回复"));
        else if (coveredBy && outcome === 'silent') add(at, t("Router 合并决定不回复"));
        else if (coveredBy) add(at, t("与另一条消息一起处理"), decisions[outcome]);
        else if (outcome !== 'silent' || !targets.length) add(at, decisions[outcome] || outcome);
        else if (router.actionEvidence.some((event) => event.kind === 'delivery.silent' && event.inboundSeq === anchor.seq &&
            targets.every((target) => event.at < target.at)) && targets.every((target) => target.at > at)) {
          add(at, t("Router 决定不直接回复这条消息"));
        }
      }
      for (const record of router.sideEffects) {
        const action = outboundActions[record.action];
        const sentMessage = record.status === 'SENT' && sentMessageLabels[record.action];
        const description = sentMessage ? null : action || (expanded ? record.action : null);
        add(record.at, sentMessage || t("外发 · {0}", outboundStates[record.status] || record.status),
          expanded ? [description, t("发送记录 #{0}", record.id)].filter(Boolean).join(' · ') : description,
          record.status === 'SENT' ? 'sent' : 'warn',
          expanded && outboundExecution(record, Array.from(reportTasks.get(record.id) ?? []).join(' · ')));
      }
      return events.sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
    }

    function toolExecution(call, receipt, thinking, seq) {
      const traceLink = (label, id) => link(label, '#/activity/' + seq + '?event=' + id);
      const output = receipt?.output;
      return h('div', { class: 'review-execution-evidence' },
        h('p', { class: 'muted' }, receipt
          ? [toolStates[receipt.status] || receipt.status || t("工具已返回"), instant(receipt.at)].join(' · ')
          : toolTrace ? t("已加载的轨迹中未找到工具返回") : t("本条消息的记录中未找到工具返回")),
        receipt && !output && toolTrace?.get(call.id) && traceLink(t("查看工具返回 · 活动 #{0}", receipt.id), call.id),
        thinking ? traceLink(t("查看调用前的思考记录 · 活动 #{0}", thinking), thinking)
          : toolTrace?.has(call.id) ? note(t("调用前未见相邻的思考正文。")) : null,
        output?.text && h('p', { class: 'review-execution-preview' }, output.text.slice(0, 240),
          (output.text.length > 240 || output.clipped) && '…'),
        call.input || receipt?.input ? detail(t("实际调用参数"), call.input || receipt?.input)
          : traceLink(t("查看实际调用参数"), call.id),
        (output?.clipped || output?.text?.length > 240) && detail(t("记录的工具返回"), output));
    }

    function outboundExecution(record, task) {
      return h('div', { class: 'review-execution-evidence' },
        task && note(t("外发关联到 {0} 的报告", task)),
        record.content?.text && h('p', { class: 'review-execution-preview' },
          record.content.text.slice(0, 240), (record.content.text.length > 240 || record.content.clipped) && '…'),
        (record.content?.clipped || record.content?.text?.length > 240) && detail(t("外发正文"), record.content),
        record.error?.text && note(record.error.text));
    }

    function reactionNote(result, hint) {
      const { anchor } = result;
      const el = h('span', {}, hint);
      const showTarget = (seq) => {
        if (seq) el.replaceChildren(t("表情加在其他用户的消息上，未交给 Router。"), ' ',
          link(t("查看原消息 #{0}", seq), '#/router-review/seq/' + seq));
      };
      if ('reactionTargetSeq' in anchor) showTarget(anchor.reactionTargetSeq);
      else if (anchor.parentId && anchor.seq > 1) {
        // Older consoles omit the target. Check one nearby page for the exact message ID.
        previousTarget ??= instance.reviewCase({ seq: anchor.seq - 1 })
          .then((previous) => previousReactionTarget(result, previous)).catch(() => null);
        previousTarget.then(showTarget);
      }
      return el;
    }

    function sequence(result, expanded = false) {
      const { anchor, decisionPoint: point, router, targets } = result;
      const receivedAt = anchor.knownAt || anchor.at;
      const hint = filteredReactionHint(anchor, result.scope.source);
      return h('section', { class: expanded ? 'panel trace-browser-card review-execution' : 'review-sequence' },
        expanded ? h('header', { class: 'review-execution-head' }, h('h2', {}, t("本条消息的执行记录")),
          link(t("查看本轮运行轨迹"), '#/activity/' + anchor.seq)) : h('h3', {}, t("处理时序")),
        expanded && !toolTrace && instance.activity && h('div', { class: 'muted', role: 'status' },
          traceError ? [traceError, button(t("重试"), load)] : t("正在核对回合中的工具调用…")),
        h('ol', { class: 'review-sequence-list' }, executionEvents(result, expanded).map(({ at, label, note, tone, body }) => h('li', { 'data-tone': tone },
          at ? h('time', { dateTime: new Date(at).toISOString(), title: instant(at) },
            new Date(at).toDateString() === new Date(receivedAt).toDateString() ? clockTime(at) : instant(at))
            : h('span', { class: 'review-sequence-time' }, '—'),
          h('div', { class: 'review-sequence-event' }, h('strong', {}, label),
            note && h('span', { class: 'review-sequence-note' }, note), body)))),
        h('div', { class: 'review-sequence-foot' },
          !point.tool && !targets.length && !point.ledger && (hint ? reactionNote(result, hint) : h('span', {}, actionLabel(result))),
          !router.sideEffects.length && h('span', {}, t("无关联外发记录"))));
    }

    function anchorMessage(anchor) {
      const body = anchor.content?.text || t("无文本正文");
      return h('details', { class: 'review-anchor' },
        h('summary', {}, h('span', { class: 'review-anchor-label' }, t("原始消息")),
          h('span', { class: 'review-anchor-preview' }, body.replace(/\s+/g, ' ').trim())),
        h('p', { class: 'review-anchor-text' }, body),
        anchor.content?.clipped && note(t("显示内容已截断")));
    }

    function draw(result) {
      current = result;
      const actor = senderLabel || result.anchor.sender || result.anchor.senderId || result.anchor.senderType || t("发言者未知");
      const source = scopeLabel || result.scope.name || result.scope.chatId;
      const scopeText = [channelLabel(result.scope.source, result.scope.connector), source, topicLabel || result.scope.threadId].filter(Boolean).join(' › ');
      const heading = card(t("消息 #") + result.anchor.seq,
        h('div', {class:'review-message-line'}, h('strong', { title: actor }, actor),
          h('time', {}, instant(result.anchor.knownAt || result.anchor.at)), h('span', {}, scopeText)),
        view !== 'after' && sequence(result),
        anchorMessage(result.anchor),
        result.selectedTaskRounds.length > 1 && h('div', {class:'trace-browser-actions'}, t("任务轮次"),
          result.selectedTaskRounds.filter((round) => round.seq).map((round) => button(t("第 ") + round.round + t(" 轮"),
            () => select('task', identity.value, round.round), {'aria-pressed':String(round.round === result.selectedTask?.round)}))));
      const actions = h('div', {class:'review-view-switch', 'aria-label':t("审查内容"), role:'group'},
        views.map(([id, label]) => button(label, () => chooseView(id), {'aria-pressed':String(view === id)})));
      const sections = [];
      if (view === 'before') {
        sections.push(workerContext(result.router.observed), card(t("Router 实际读到的片段"),
          note(result.coverage.fullModelContext ? t("已有完整模型上下文。") : t("这里展示留存的回合输入、追加输入和部分工具返回。系统提示和此前的完整模型会话无法从这些记录还原。")),
          result.router.observed.length ? steps(result.router.observed) : note(t("未找到决策前的 Router 输入片段。")),
          result.router.memory.length ? h('details', {class:'review-disclosure'}, h('summary', {}, t("关联记忆记录")), steps(result.router.memory)) : null),
        reviewContext(result));
      } else if (view === 'after') {
        sections.push(sequence(result, true),
          result.targets.length > 0 && workerRounds(result),
          result.router.actionEvidence.length > 0 && h('details', { class: 'review-extra' },
            h('summary', {}, t("原始活动记录")), steps(result.router.actionEvidence)),
          result.scope.kind !== 'event' && h('details', {
            class: 'review-extra review-execution-context',
            open: Boolean(pane.querySelector('.review-execution-context[open]')),
            ontoggle: (event) => { if (event.currentTarget.open) contextScroll.latest(); },
          }, h('summary', {}, t("同一会话之后的消息")), reviewContext(result)));
      } else {
        sections.push(annotation(result));
      }
      const workbarHadFocus = pane.querySelector('.review-view-switch')?.contains(document.activeElement);
      pane.replaceChildren(heading, actions,
        (result.coverage.truncatedEvidence || result.coverage.promptClipped) &&
          h('p', {class:'review-status'}, t("部分证据已截断。")) || '',
        ...sections.filter(Boolean));
      if (workbarHadFocus) actions.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    }

    async function loadToolTrace(result) {
      if (toolTrace || traceRequest || !instance.activity) return;
      traceError = null;
      try {
        traceRequest = instance.activity({ seq: result.anchor.seq });
        const trace = await traceRequest;
        if (!alive()) return;
        const direct = new Map(result.router.actionEvidence.filter((event) => event.kind === 'agent.tool_called').map((event) => [event.id, event]));
        toolTrace = reviewToolTrace(trace.activities, result.anchor, direct);
      } catch (err) {
        traceError = errorText(err);
      } finally { traceRequest = null; }
      if (alive() && view === 'after' && current?.anchor.seq === result.anchor.seq) {
        pane.querySelector('.review-execution')?.replaceWith(sequence(current, true));
      }
    }

    async function load() {
      if (!initial) {
        pane.replaceChildren(card(t("查看消息详情"), note(t("输入消息序号或任务 ID，也可以从「消息与决策」或 Worker 任务打开消息详情。"))));
        return;
      }
      const token = ++generation;
      pending = true;
      pane.inert = true;
      pane.setAttribute('aria-busy','true');
      try {
        const result = await instance.reviewCase({ ...initial, phase, offset: offsets.at(-1) || undefined });
        if (token !== generation || !alive()) return;
        onLoad?.(result);
        draw(result);
        if (view === 'after') loadToolTrace(result);
      } catch (err) {
        if (token === generation && alive()) {
          const missing = err?.code === 'review_case_not_found';
          pane.replaceChildren(card(missing ? t("未找到对应记录") : t("无法加载消息详情"),
            note(errorText(err)), !missing && button(t("重试"), load)));
        }
      } finally {
        if (token === generation && alive()) { pending = false; pane.inert = false; pane.removeAttribute('aria-busy'); }
      }
    }

    pane.append(note(t("正在加载消息详情…")));
    load();
    return root;
  };
}
