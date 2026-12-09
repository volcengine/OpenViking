// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { language, localized, t } from './i18n.js';
import { inputSections, routerInputView } from './router-input.js';
import { timelineScroll } from './timeline-scroll.js';

const decisions = localized(() => ({
  create: t("新建 Worker"), route: t("路由到已有 Worker"), reopen: t("重开 Worker 任务"),
  delegated: t("已委派 Worker"), silent: t("保持静默"), delivered: t("已结算投递"), missing: t("缺少决策"),
  unsettled: t("未观察到最终结算"),
}));
const labels = localized(() => [['reasonable',t("合理")],['unreasonable',t("不合理")],['insufficient',t("证据不足")]]);
const instant = (value) => value ? new Date(value).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', {hour12:false}) : '—';
const timestampLabel = localized(() => ({ tool_call: t("Router 工具调用"), task_link: t("任务接单记录"), ledger: t("账本时间"), ingress: t("入站时间") }));

export function reviewLookup(h, select, value = '') {
  const form = h('form', { class: 'panel trace-browser-card trace-browser-actions review-lookup' });
  const input = h('input', {
    class: 'trace-browser-search', 'aria-label': t("任务 ID 或输入序号"),
    placeholder: t("直达 #seq 或任务 ID"), value,
  });
  const invalid = h('span', { role: 'alert', class: 'muted' });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    invalid.textContent = '';
    const target = input.value.trim().replace(/^#(?=\d)/, '');
    if (/^t\d{1,6}$/.test(target)) select('task', target);
    else if (/^[1-9]\d{0,15}$/.test(target)) select('seq', target);
    else invalid.textContent = t("请输入任务 ID 或正整数输入序号。");
  });
  form.append(input, h('button', { type:'submit', class:'btn small primary' }, t("定位")), invalid);
  return form;
}

export function createReviewCasePage({ h, errorText, select, channelLabel, createSelect }) {
  return function reviewPage({ identity, instance, sourceId, alive, scopeLabel, topicLabel, senderLabel, onLabelChange, onOpenTrace, onResolved }) {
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

    let view = 'before';
    let current;
    const drafts = new Map();
    let checkpoint = null;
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
        'agent.tool_completed':t("工具返回"), 'agent.tool':t("工具返回"), 'memory.attached':t("附加记忆") };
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

    function worker(result) {
      if (!result.targets.length) return card(t("Worker 接单与反馈"), note(t("没有以当前事件关联到 Worker 任务。")));
      return card(t("Worker 接单与反馈"),
        note(t("以下是关联任务轮次的下游证据，可和 Router 的决策前输入对照。")),
        result.targets.map((target) => h('details', {class:'review-disclosure',open:target.id===result.selectedTask?.id && target.round===result.selectedTask?.round},
          h('summary', {}, target.id + t(" · 第 ") + target.round + t(" 轮 · ") + target.title),
          h('div', {class:'trace-browser-actions'}, chip(decisions[target.relation]), target.runtime && chip(target.runtime),
            chip(instant(target.at)), target.outcome && chip(target.outcome)),
          detail(t("任务当前保存的路由备注"), target.routingNote), detail(t("任务当前保存的记忆线索"), target.memoryLeads),
          h('h3', {}, t("该轮实际收到的任务输入")),
          h('ul', {}, target.inputs.map((item) => h('li', {}, metaCode('task_inputs #' + item.id), ' · ' + item.role,
            item.seq != null && t(" · 输入 #") + item.seq, item.deliveredAt && t(" · 已交给 Worker"),
            item.handedBackAt && t(" · 已退回"), detail(t("输入正文"), item.content)))),
          h('h3', {}, t("该轮报告与交付")),
          target.reports.length ? h('ol', {class:'trace-browser-timeline'}, target.reports.map((item) => h('li', {},
            chip(item.state), ' ', metaCode('task_reports #' + item.id), ' ', note(instant(item.at)),
            item.relayedAt && chip(t("已进入 Router 转报流程")), item.settledBy && chip(t("结算 ") + item.settledBy),
            item.outboxId && chip('outbox #' + item.outboxId), item.deliveryStatus && chip(t("外发 ") + item.deliveryStatus),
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
            status:'review_only', checkpoint:result.checkpoint, cutoff:result.decisionPoint.ts, anchor:result.anchor,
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
          options: [['', t("未选择")], ['reply', t("直接回复")], ['wait', t("等待更多信息")], ['silent', t("保持静默")],
            ['create', t("新建 Worker")], ['route', t("路由到已有 Worker")], ['reopen', t("重开已有任务")],
            ['other', t("其他（写入依据）")]],
          onChange: (value) => change('expectedAction', value),
        }).el),
        (result.targets.length > 0 || values.delegation) && options('delegation', t("Worker 的选择与任务范围是否合理")),
        h('textarea', {class:'trace-browser-search', rows:'3', 'aria-label':t("判定依据记录"),
          placeholder:t("写下依据、未观察到的条件或替代动作"), oninput:(event)=>change('note',event.target.value)}, values.note ?? ''),
        feedback,
        note(t("这份标注对应消息 #") + result.anchor.seq + t(" 的") + (result.checkpoint === 'routing' ? t("接单时刻") : t("决策结算时刻")) + '。'),
        h('div',{class:'trace-browser-actions'},button(t("导出已记录输入"),()=>save(false)),button(t("导出审阅包"),()=>save(true))),
        note(t("审阅包保存当前展示的上下文和分页位置。输入只包含现有证据，仍需补齐历史上下文才能精确复放。")));
    }

    const views = [['before', t("决策前证据")], ['after', t("动作与后续")], ['verdict', t("人工评审")]];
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
      if (result.checkpoint === 'decision' && point.ledger?.coveredBy) return t("由另一条输入合并结算");
      if (point.tool?.tool) {
        const tools = { stay_silent:t("保持静默"), reply_message:t("回复消息"), send_message:t("发送消息"),
          notify_owner:t("通知负责人"), task_create:t("新建 Worker"), task_route:decisions[point.selected] || t("路由到 Worker") };
        return tools[point.tool.tool] || point.tool.tool;
      }
      if (point.selected === 'unsettled') {
        if (result.router.actionEvidence.some((step) => step.kind === 'agent.decision_missing')) return t("有缺失决策记录");
        if (result.anchor.listen === 'held' && !result.router.observed.length) return t("监听暂留，未见决策");
      }
      return decisions[point.selected] || point.selected;
    }

    function draw(result) {
      current = result;
      const point = result.decisionPoint;
      const actor = senderLabel || result.anchor.sender || result.anchor.senderId || result.anchor.senderType || t("发言者未知");
      const source = scopeLabel || result.scope.name || result.scope.chatId;
      const scopeText = [channelLabel(result.scope.source, result.scope.connector), source, topicLabel || result.scope.threadId].filter(Boolean).join(' › ');
      const heading = card(t("消息 #") + result.anchor.seq,
        h('div', {class:'review-message-line'}, h('strong', {}, actor), h('time', {}, instant(result.anchor.at)), scopeText),
        h('div', {class:'review-anchor-text'}, result.anchor.content?.text || t("无文本正文")),
        h('dl', {class:'review-facts'},
          h('div', {}, h('dt', {}, t("Router 动作或结算")), h('dd', {}, actionLabel(result)),
            note(point.tool ? t("记录了工具调用") : result.checkpoint === 'routing' && result.selectedTask ? t("依据任务接单记录") :
              point.ledger ? t("依据决策账本") : t("依据已留存记录"))),
          h('div', {}, h('dt', {}, t("关联 Worker")), h('dd', {}, result.targets.length
            ? result.targets.map((target) => t("{0} · 第 {1} 轮", target.id, target.round)).join('、') : t("未见关联任务"))),
          h('div', {}, h('dt', {}, t("判断依据的时间边界")), h('dd', {}, stampSource(point), ' · ', instant(point.ts)))),
        result.selectedTaskRounds.length > 1 && h('div', {class:'trace-browser-actions'}, t("任务轮次"),
          result.selectedTaskRounds.filter((round) => round.seq).map((round) => button(t("第 ") + round.round + t(" 轮"),
            () => select('task', identity.value, round.round), {'aria-pressed':String(round.round === result.selectedTask?.round)}))));
      const actions = h('div', {class:'review-view-switch', 'aria-label':t("审查内容"), role:'group'},
        views.map(([id, label]) => button(label, () => chooseView(id), {'aria-pressed':String(view === id)})));
      const boundary = result.targets.length > 0 ? h('div', { class: 'review-boundary' }, t("审查时刻"),
        createSelect({
          label: t("审查时刻"), className: 'select-sm', value: result.checkpoint,
          options: [['routing', t("Worker 接单时")], ['decision', t("Router 结算时")]],
          onChange: (value) => { checkpoint = value; offsets = [0]; load(); },
        }).el) : null;
      const sections = [];
      if (view === 'before') {
        sections.push(reviewContext(result), card(t("Router 实际读到的片段"),
          note(result.coverage.fullModelContext ? t("已有完整模型上下文。") : t("这里只能核对留存片段，完整模型上下文尚未验证。")),
          result.router.observed.length ? steps(result.router.observed) : note(t("未找到这个时刻之前的 Router 输入片段。")),
          result.router.memory.length ? h('details', {class:'review-disclosure'}, h('summary', {}, t("关联记忆记录")), steps(result.router.memory)) : null));
      } else if (view === 'after') {
        sections.push(card(t("Router 动作与送达"),
          point.tool ? h('div', {}, chip(point.tool.tool), detail(t("实际调用参数"), point.tool.input))
            : note(t("未匹配到这个判断时刻的精确工具调用。")),
          point.ledger && h('p', {}, t("账本结算 · "), decisions[point.ledger.outcome] || point.ledger.outcome,
            point.ledger.coveredBy && t(" · 由其他输入覆盖"), ' · ', instant(point.ledger.at)),
          result.router.actionEvidence.length ? h('details', {class:'review-disclosure'}, h('summary', {}, t("关联活动记录")), steps(result.router.actionEvidence)) : null,
          result.router.sideEffects.length ? messages(result.router.sideEffects) : note(t("没有按本条输入关联的外发记录。")),
          onOpenTrace
            ? button(t("查看本轮执行轨迹 ›"), () => onOpenTrace(result.anchor.seq), { class: 'link-btn' })
            : link(t("查看本轮执行轨迹 ›"), '#/conversations?seq=' + encodeURIComponent(result.anchor.seq) + '&tab=trace')),
          worker(result), reviewContext(result));
      } else {
        sections.push(annotation(result));
      }
      const workbarHadFocus = pane.querySelector('.review-workbar')?.contains(document.activeElement);
      pane.replaceChildren(heading, h('div', {class:'review-workbar'}, actions, boundary),
        (result.coverage.truncatedEvidence || result.coverage.promptClipped) && h('p', {class:'review-status'}, t("部分证据已截断。")) || '',
        ...sections);
      if (workbarHadFocus) actions.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
    }

    function stampSource(point) {
      return timestampLabel[point.timestampSource] || t("时间来源未知");
    }

    async function load() {
      if (!initial) {
        pane.replaceChildren(card(t("按输入构建用例"), note(t("输入 Vika 消息序号或任务 ID。也可以从 Router 消息或 Worker 任务直接进入评审。"))));
        return;
      }
      const token = ++generation;
      pending = true;
      pane.inert = true;
      pane.setAttribute('aria-busy','true');
      try {
        const result = await instance.reviewCase({ ...initial, checkpoint, phase, offset: offsets.at(-1) || undefined });
        if (token !== generation || !alive()) return;
        onResolved?.(result);
        draw(result);
      } catch (err) {
        if (token === generation && alive()) pane.replaceChildren(card(t("无法打开评审用例"), note(errorText(err)), button(t("重试"), load)));
      } finally {
        if (token === generation && alive()) { pending = false; pane.inert = false; pane.removeAttribute('aria-busy'); }
      }
    }

    pane.append(note(t("正在读取用例证据…")));
    load();
    return root;
  };
}
