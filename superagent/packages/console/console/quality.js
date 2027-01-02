// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { datePicker, periodText } from './quality-dates.js';
import { matchingGoal } from './quality-history.js';
import { assessmentStatus } from './quality-history-timeline.js';
import { historyHref, localDay, qualityHref } from './quality-range.js';
import { auditLimit, matchesRule, ruleGroup, ruleTree, semanticRules } from './quality-rules.js';

const size = 12;
const savedPageSize = 24;
const number = n => n.toLocaleString();
const ids = seqs => (seqs ?? []).map(s => '#' + s).join(' · ');

export function explain(key, value) {
  switch (key) {
    case 'repeatCorrection': return t("同一用户在同一会话内 30 分钟内再次使用纠正用语，上一条为 #{0}。",value);
    case 'correction': case 'complaint': case 'takeover': return t("消息里有相关说法，请回到对话确认用户在说谁、哪件事。");
    case 'handoffs': return t("30 分钟内连续转交，任务顺序为 {0}。", value.join(' → '));
    case 'reopened': return t("{0} 在 30 分钟内至少重开两次，当前为第 {1} 轮。", value.task,value.round);
    case 'settingRefused': return t("{0} 第 {1} 轮拒绝了指定的{2}，已切回 Worker 默认设置重试。见活动 #{3}。",
      value.task,value.round,value.what === 'model' ? t("模型") : t("推理档位"),value.id);
    case 'workerFailure': return t("{0} 执行报错，见活动 #{1}。任务轮次的结果需另行核对。", value.task,value.id);
    case 'roundFailed': case 'blocked': return t("{0} 第 {1} 轮已记录该结果。", value.task,value.round);
    case 'runningLong': return t("{0} 第 {1} 轮开始至今 {2} 分钟，不含当前等待用户回复的任务。", value.task,value.round,value.minutes);
    case 'switches': return t("{0} 在 30 分钟内至少切换两次运行时，见活动 #{1}。", value.task,value.id);
    case 'reportUncertain': return t("{0} 的报告 #{1} 有发送尝试，渠道结果不确定。", value.task,value.report);
    case 'routerFailure': return t("活动 #{0} 记录本轮运行失败，同一轮可能涉及多条输入。", value.id);
    case 'quota': case 'rateLimit': case 'timeout': case 'interrupted': case 'authFailure': return t("{0} 的失败记录匹配此原因，见活动 #{1}。", value.task || 'Router',value.id);
    case 'failureRun': case 'restarts': return t("{0} 连续失败 {1} 次，相邻间隔不超过 10 分钟，见活动 #{2}。", value.task || 'Router',value.count,value.id);
    case 'fallbackFailed': case 'loopStopped': return t("见活动 #{0} 的运行记录。", value);
    case 'timerSchedule': return t("活动 #{0} 创建定时任务时，执行时间或重复规则未通过校验。",value.id);
    case 'timerDelivery': return t("活动 #{0} 创建定时任务时，投递目标未通过校验。",value.id);
    case 'queryLimit': return t("活动 #{0} 的 {1} 查询结果超过输出上限，可减少每页条数。",value.id,value.tool);
    case 'queryJson': return t("活动 #{0} 的 {1} 返回了无法解析的 JSON，无法确认是否超限。",value.id,value.tool);
    case 'withdrawnReply': return value.status === 'FAILED'
      ? t("发送记录 #{0} 中，飞书因原消息已撤回而拒绝回复（230011）。",value.outbox)
      : t("飞书报告原消息已撤回（230011），发送记录 #{0} 仍标为结果不确定。",value.outbox);
    case 'toolFailure': case 'toolArgs': case 'toolDenied': case 'toolUnavailable': case 'toolTimeout': case 'toolBudget': case 'searchArgs': case 'writeFailed': case 'readFailed': return t("工具 {0} 返回失败，见活动 #{1}。", value.tool,value.id);
    case 'searchEmpty': return t("5 分钟内相邻两次检索均明确返回空结果，见活动 #{0} 和 #{1}。", value.first,value.last);
    case 'compactRepeat': return t("压缩事件 #{0} 前后各 5 分钟内，{1} 使用相同参数成功调用两次。", value.compact,value.tool);
    case 'firstSlow': return t("从收到消息到首次正文回复用了 {0} 秒，发送记录 #{1}。", value.seconds,value.outbox);
    case 'finalSlow': return t("从收到起始消息到发出 {0} 第 {1} 轮的完成报告用了 {2} 分钟，发送记录 #{3}。", value.task,value.round,value.minutes,value.outbox);
    case 'unanswered': return t("活动 #{0} 中用户单独 @ 了助手。未找到这条消息的处理决定。",value.id ?? value);
    case 'blockedReply': return t("新消息到达，回复在活动 #{0} 被拦截。之后未找到原消息的处理决定。",value.id);
    case 'silentMention': return t("Router 决定不回复。请核对是否有人已回答，或用户仍在等结果。");
    case 'sharedMention': return value.decision === 'silent'
      ? t("Router 在处理另一条输入时决定不回复这条消息。请核对是否合理。")
      : t("Router 在处理另一条输入时将这条消息标为已处理。请核对实际回复是否回答了问题。");
    case 'chase': return t("同一用户在 30 分钟内发过 #{0}，本条出现催问用语。", value);
    case 'bots': return t("自上一条真人消息起已连续收到 {0} 条 Bot 消息，本条回复本机 Bot，且本机又有发送记录。", value);
    case 'repeatReturn': return t("{0} 对同一条消息退回 {1} 次。", value.task,value.count);
    case 'sameTitle': return t("同一会话范围内 10 分钟内创建 {0} 和 {1}，标题相同。请核对任务目标。", value.first,value.next);
    case 'stale': return t("同一决策因新输入被拦截 {0} 次，最近一次为活动 #{1}。", value.count,value.id);
    case 'sentMissing': return t("有发送记录 #{0}，同时存在缺决策告警或记录。请核对实际覆盖范围。", value);
    case 'scope': return t("活动 #{0} 拒绝了请求（{1}）。需核对目标与覆盖的消息。", value.id,value.code);
    case 'uncertain': return t("发送记录 #{0} 无法确认结果。请先核对渠道，避免重复发送。", value);
    case 'duplicate': return t("发送 #{0} 和 #{1} 在 2 分钟内发往同一目标，正文相同，渠道消息 ID 不同。", value.first,value.next);
    case 'retry': return t("{0} 使用相同参数在 5 分钟内失败两次，见调用 #{1} 和 #{2}。", value.tool,value.first,value.last);
    case 'streak': return t("2 分钟内连续失败 {0} 次，见活动 #{1} 至 #{2}。", value.count,value.first,value.last);
    case 'searchFailed': return t("活动 #{0} 的记忆检索失败，请核对参数和工具返回。", value);
    case 'searchRetry': return t("检索调用 #{0} 和 #{1} 使用相同参数且均失败。", value.first,value.last);
    case 'temporary': return t("原消息含一次性限定词，调用 #{0} 写入了偏好。需核对写入内容。", value.id);
    case 'tablePreference': return t("输入 #{0} 的偏好要求避免 Markdown 表格，回复 #{1} 包含此格式。", value.input,value.outbox);
    case 'slow': return t("活动 #{0} 所在轮次耗时 {1} 秒，共 {2} 条输入，按最后一条定位。", value.id,value.seconds,value.batch);
    case 'tokens': return t("活动 #{0} · {1} · {2}，扣除缓存读取后为 {3} Token，本轮关联 {4} 条输入。",
      value.id, value.runtime || 'Router', value.scope === 'turn' ? t("整轮累计") : t("最后一次调用"), number(value.fresh), value.batch);
    case 'unrelayed': return value.expired ? t("{0} 完成报告 #{1} 已停止转达，未关联发送记录。",value.task,value.report)
      : t("{0} 完成报告 #{1} 已等待至少 15 分钟，未关联发送记录。",value.task,value.report);
    case 'redispatch': return t("{0} 的完成报告已发送，{1} 秒后又交给 {2}。需核对回复覆盖范围和新请求。", value.task, (value.delay / 1000).toFixed(1), value.next);
    case 'returned': return value.next ? t("{0} 退回后转交 {1}", value.task, value.next) : t("{0} 退回，未见后续转交其他任务", value.task);
    case 'multi': return value.join(' → ');
    case 'thread': return value.sent ? t("拦截后同一消息序号有发送记录，需核对回复目标和内容。") : t("末次拦截后未见同一消息序号的发送记录。");
    case 'missing': return t("活动 #{0} 记录了缺少决策告警", value);
    case 'nudged': return t("共提醒 {0} 次", value);
  }
}

function ruleHint(key) {
  switch (key) {
    case 'unanswered': case 'blockedReply':
      return t("仅看群里单独 @ 助手已满 10 分钟的真人消息。未见关联回复、表情或派发。旧记录可能缺少合并关系，同轮的其他回复仅供核对。");
    case 'silentMention': case 'sharedMention':
      return t("仅看群里单独 @ 助手已满 10 分钟的真人消息。这里记录了 Router 的选择，需结合原会话判断是否合理。");
    case 'feedbackAll': return t("汇总可能的不满、纠正、催问和要求停止或接管的消息，每条只算一次。");
    case 'complaint': return t("真人私聊、单独提及助手或回复助手时，检查消息前 500 个字符中的“听不懂”“答非所问”等表达。转述或请求解释也可能命中。");
    case 'feedback': case 'correction': case 'repeatCorrection': case 'takeover':
      return t("先看用户在跟谁说话、说了什么。再结合之前的请求、回复和操作，判断用户是否在反馈助手的问题。");
    case 'temporary': return t("消息含“仅限本次”等临时要求，未见“以后”等长期用语，同一消息关联的偏好写入工具返回成功。需核对写入内容。");
    case 'tablePreference': return t("仅检查单条飞书输入。模型收到的偏好中有禁用 Markdown 表格的表述，直接回复该消息的 Markdown 正文仍含表格。");
    case 'uncertain': return t("发送或回复记录为 UNCERTAIN。渠道调用报错或进程中断都可能造成这一状态，不能据此认定发送失败。");
    case 'chase': return t("同一用户在同一会话范围内 30 分钟内再次发言，私聊或单独提及机器人，并含催问用语。未判断上一条是否已答复。");
    case 'tokens': return t("只检查能关联消息的成功 Router 轮次。按运行时记录的最后一次调用或整轮累计分别计算，统计范围不明或缺少缓存读数时跳过。");
  }
}

function tokenCoverage(c) {
  if (!c?.eligible) return '—';
  const scopes = [c.lastCall && t("最后一次调用"), c.turn && t("整轮累计")].filter(Boolean);
  return [scopes.join(' / '), number(c.lastCall+c.turn)+'/'+number(c.eligible)].filter(Boolean).join(' · ');
}

function latencyTable(h, latency, duration) {
  if (!latency?.requests) return null;
  const labels = {
    dispatch:t("收到至建单"), queue:t("建单至首次执行"), execution:t("首次执行至报告"),
    relay:t("报告生成至入队"), transport:t("入队至渠道确认"),
    firstReply:t("首次正文回复"), firstResult:t("首份报告送达"), complete:t("全部分项送达"),
  };
  return h('div', { class:'qa-scroll qa-latency' },
    h('table', {},
      h('thead', {}, h('tr', {}, [t("任务耗时阶段"),t("有效样本"),'P50','P95'].map(v => h('th',{scope:'col'},v)))),
      h('tbody', {}, Object.entries(labels).map(([key,label]) => {
        const s = latency[key];
        return h('tr', {}, h('th',{scope:'row'},label), h('td',{},s?.count ?? '—'),
          ...[s?.p50,s?.p95].map(n => h('td',{},n == null ? '—' : duration(n) || t("{0} 秒",0))));
      }))),
    h('div', { class:'panel-foot' },
      t("已关联 {0} 条请求。前五项按任务轮次统计，后三项按请求统计。首次正文排除表情回应和主人私报，送达耗时只统计渠道已确认的结果。",latency.requests)));
}

function performancePanel(h, data, duration) {
  const count = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : number(n);
  const search = data.search;
  const series = new Map();
  const date = new Date(data.start);
  date.setHours(0,0,0,0);
  while (data.start < data.end && date.getTime() < data.end) {
    series.set(localDay(date),0);
    date.setDate(date.getDate()+1);
  }
  const hits = data.rows.filter(r => r.controlFor == null).map(r => [r.received,1]);
  for (const [at,n] of hits) {
    const key = localDay(at);
    series.set(key,(series.get(key) || 0)+n);
  }
  const top = Math.max(...series.values(),1);
  return h('details', { class:'panel qa-perf' },
    h('summary', {}, t("每日命中趋势、运行耗时与 Token"), h('span', { class:'muted' },
      t("记忆检索成功 {0} 次，失败 {1} 次", search.completed, search.failed))),
    h('div', { class:'qa-trend' }, [...series].map(([key,n]) =>
      h('div', { title:key+' · '+t("{0} 条消息",n) }, h('b',{},n),
        h('i',{style:'height:'+ (2+50*n/top)+'px'}),key.slice(5).replace('-','/')))),
    latencyTable(h,data.latency,duration),
    h('div', { class:'qa-scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, [t("角色"), t("结束轮次"),t("失败轮次"),'P50','P95',t("输入 Token"),t("缓存 Token"),t("输出 Token"),t("Token 规则覆盖轮次")].map((v) => h('th',{},v)))),
      h('tbody', {}, data.turns.map((s) => h('tr', {},
        [s.role + (s.runtime ? ' · ' + s.runtime : ''), s.total, s.failed,
          ...[s.p50,s.p95].map((n) => n == null ? '—' : duration(n) || '0s'),
          ...[s.input,s.cached,s.output].map((n) => s.measured ? count(n) : '—'),tokenCoverage(s.tokenChecks)].map((v) => h('td',{},v))))))),
    h('div', { class:'panel-foot' }, t("耗时只统计有完成耗时的成功轮次。Token 按运行时原始字段汇总，Worker 输入可能不含缓存，不能直接相除。"),
      (data.coverage?.routerUnlinked || data.coverage?.workerUnlinked) > 0 &&
        h('div',{},t("无法关联到窗口内消息的失败轮次有 Router {0} 轮、Worker {1} 轮，仅计入运行统计。",
          data.coverage.routerUnlinked,data.coverage.workerUnlinked))));
}

export function ruleLabels() {
  return {
    all:t("任一命中"), routing:t("任务调度"), decision:t("Router 决策"), delivery:t("消息投递"),
    redispatch:t("完成报告发出后又跨任务派发"), returned:t("Worker 退回"), multi:t("多个任务接手同一消息"),
    missing:t("缺少决策告警"), nudged:t("多次提醒补决策"), thread:t("话题目标不符被拦截"),
    feedback:t("用户反馈"),feedbackAll:t("可能的反馈"),
    execution:t("Worker 执行"),
    runtime:t("运行时异常"),
    context:t("上下文"),
    repeatCorrection:t("疑似短时间内重复纠正"),
    correction:t("疑似用户纠正"),
    complaint:t("疑似用户不满"),
    takeover:t("疑似要求停止或接管"),
    handoffs:t("短时间多次转交"),
    reopened:t("多次重开任务"),
    workerFailure:t("Worker 执行报错"),
    settingRefused:t("Worker 拒绝指定模型或推理档位"),
    roundFailed:t("任务轮次失败"),
    blocked:t("任务受阻"),
    runningLong:t("排队或运行 ≥ 2 小时"),
    restarts:t("同轮连续重试失败"),
    switches:t("多次切换运行时"),
    reportUncertain:t("完成报告发送结果不确定"),
    routerFailure:t("Router 轮次失败"),
    quota:t("额度耗尽"),
    rateLimit:t("请求限流"),
    timeout:t("运行超时"),
    interrupted:t("连接中断或进程退出"),
    authFailure:t("鉴权失败"),
    failureRun:t("连续运行失败"),
    fallbackFailed:t("运行时切换失败"),
    toolFailure:t("工具调用失败（不含投递拦截）"),
    timerSchedule:t("定时任务时间参数错误"),
    timerDelivery:t("定时任务投递参数错误"),
    queryLimit:t("飞书消息查询结果超限"),
    queryJson:t("飞书消息查询结果无法解析"),
    withdrawnReply:t("回复已撤回的飞书消息"),
    toolArgs:t("参数校验失败"),
    toolDenied:t("权限不足"),
    toolUnavailable:t("工具或服务不可用"),
    toolTimeout:t("工具超时"),
    toolBudget:t("触达工具调用上限"),
    loopStopped:t("重复调用被中止"),
    searchArgs:t("检索参数被拒"),
    searchEmpty:t("连续检索无结果"),
    writeFailed:t("记忆或资源写入失败"),
    readFailed:t("记忆或上下文读取失败"),
    compactRepeat:t("压缩后重复调用"),
    firstSlow:t("首次正文回复 ≥ 2 分钟"),
    finalSlow:t("完成报告发送 ≥ 30 分钟"),
    audit:t("未命中抽查"),
    speech:t("Router 发言"),
    tools:t("工具调用"),
    memory:t("记忆使用"),
    performance:t("运行性能"),
    unanswered:t("单独 @ 后缺少决策记录"),
    blockedReply:t("回复被拦截后仍缺决策"),
    silentMention:t("单独 @ 后决定不回复"),
    sharedMention:t("单独 @ 后合并处理"),
    chase:t("同一用户疑似催问"),
    bots:t("Bot 连续对话"),
    repeatReturn:t("同一任务多次退回"),
    unrelayed:t("完成报告未转达"),
    sameTitle:t("短时间内重复创建同名任务"),
    stale:t("决策过期多次被拦截"),
    sentMissing:t("已发送但有缺决策记录"),
    scope:t("回复归属或覆盖范围被拒"),
    uncertain:t("发送结果不确定"),
    duplicate:t("疑似重复发送"),
    retry:t("相同工具和参数反复失败"),
    streak:t("连续多次工具失败"),
    searchFailed:t("记忆检索调用失败"),
    searchRetry:t("相同参数反复检索失败"),
    temporary:t("疑似将临时要求写入偏好"),
    tablePreference:t("表格格式疑似违反偏好"),
    slow:t("Router 单轮耗时 ≥ 5 分钟"),
    tokens:t("Router 输入扣除缓存读取后 ≥ 10 万 Token"),
    overlap:t("多规则命中"), priority:t("重点消息"), controls:t("相似的未命中消息"),
  };
}

export function qualityView({ h, pageHead, instanceName, reviewSelectionHref, time, duration, data, query, range,
  savedAnalyses = null, errorText = (e) => String(e) }) {
  const names = ruleLabels();
  const journeyHref = row => ['group','p2p'].includes(row.chatType)
    ? historyHref(range,{seq:row.seq}) : '#/task-history/seq/'+row.seq;
  const head = pageHead(t("质量分析"),[instanceName,periodText(data,time)],datePicker(h,range,data));
  const samples = [...data.rows,...(data.audit ?? [])];
  const counts = {...data.counts,all:data.candidates,controls:data.controls,audit:data.audit?.length ?? 0};
  const tree = ruleTree(counts,available);
  const rules = tree.flatMap((g) => g.rules);
  const hitCount = data.candidates;
  const hasSavedTab = savedAnalyses != null;
  const savedItems = Array.isArray(savedAnalyses?.items) ? savedAnalyses.items : [];
  let activeTab = hasSavedTab && query.get('tab') === 'saved' ? 'saved' : 'rules';
  function available(key) {
    if (data.unavailable?.includes(key)) return false;
    if (['returned','repeatReturn'].includes(key)) return data.handback;
    return key !== 'redispatch' || data.reports;
  }
  let selected = Object.hasOwn(names,query.get('rule')) ? query.get('rule') : 'all';
  let showEmpty = query.get('empty') === '1';
  if (selected !== 'all' && !counts[selected]) showEmpty = true;
  let page = Math.max(1, Number.parseInt(query.get('page'),10) || 1);
  let savedPage = 1;
  const search = h('input', { type:'search', value:activeTab === 'rules' ? (query.get('q') ?? '') : '', placeholder:t("搜索序号、会话或消息"), 'aria-label':t("搜索序号、会话或消息") });
  const savedSearch = h('input', { type:'search', value:activeTab === 'saved' ? (query.get('q') ?? '') : '', placeholder:t("查找目标或消息序号"), 'aria-label':t("查找目标或消息序号") });
  const panel = h('section', { class:'panel qa-panel' });
  const queue = h('section', { class:'panel qa-queue' });
  const results = h('div', {});
  const switches = h('div',{class:'qa-switch'});
  const heading = h('div', { class:'qa-heading', 'aria-live':'polite' });
  const perf = performancePanel(h,data,duration);
  const rulesSection = h('div', { class:'qa-section', hidden: activeTab !== 'rules' }, panel, perf, switches, queue);
  const savedSection = h('section', { class:'panel qa-saved-panel', hidden: activeTab !== 'saved' });
  const savedHeading = h('div', { class:'qa-heading', 'aria-live':'polite' });
  const savedResults = h('div', { class:'qa-saved-list' });
  const viewBar = hasSavedTab ? h('div', { class:'qa-view-bar' }) : null;

  function updateUrl() {
    const params = new URLSearchParams();
    if (activeTab === 'saved' && hasSavedTab) {
      params.set('tab','saved');
      if (savedSearch.value) params.set('q',savedSearch.value);
    } else {
      if (selected !== 'all') params.set('rule',selected);
      if (showEmpty) params.set('empty','1');
      if (page > 1) params.set('page',page);
      if (search.value) params.set('q',search.value);
    }
    history.replaceState(history.state,'',qualityHref(range,params));
  }
  function switchView(nextTab) {
    if (!hasSavedTab || activeTab === nextTab) return;
    activeTab = nextTab;
    rulesSection.hidden = activeTab !== 'rules';
    savedSection.hidden = activeTab !== 'saved';
    drawViewBar();
    if (activeTab === 'saved') drawSaved();
    else drawRows();
    updateUrl();
  }
  function drawViewBar() {
    if (!viewBar) return;
    const items = [
      ['rules', t("规则筛选"), number(data.candidates)],
      ['saved', t("分析记录"), savedAnalyses?.error ? '!' : number(savedItems.length)],
    ];
    viewBar.replaceChildren(
      h('div', { class:'seg-pill qa-views', role:'tablist', 'aria-label':t("质量分析视图") },
        items.map(([id, label, countText]) => h('button', {
          type:'button',
          role:'tab',
          'data-qa-tab':id,
          'aria-selected':String(activeTab === id),
          class:activeTab === id ? 'active' : '',
          onclick:() => switchView(id),
        }, label, ' ', h('span', { class:'qa-tab-count' }, countText)))),
      h('span', { class:'muted qa-view-hint' },
        activeTab === 'saved'
          ? t("已保存的本机任务历程记录，点击条目可在右侧抽屉展开。")
          : t("点击任意消息的「任务历程」可在当前页直接展开抽屉。")));
  }
  function drawSaved() {
    if (!hasSavedTab) return;
    const term = savedSearch.value.trim().toLowerCase();
    const matched = savedItems.filter((item) => matchingGoal(item, term) >= 0);
    const pages = Math.max(1, Math.ceil(matched.length / savedPageSize));
    savedPage = Math.min(pages, Math.max(1, savedPage));
    savedHeading.replaceChildren(
      h('h2', {}, t("已保存的任务历程")),
      h('span', { class:'chip' }, t("{0} 条记录", matched.length)),
      ...(term ? [h('button', { class:'qa-reset', type:'button', onclick:() => { savedSearch.value = ''; savedPage = 1; drawSaved(); updateUrl(); } }, t("清除筛选"))] : []));
    if (savedAnalyses?.error) {
      savedResults.replaceChildren(
        h('div', { class:'qa-saved-empty' },
          h('div', { class:'banner bad', role:'alert' }, errorText(savedAnalyses.error))));
      return;
    }
    const slice = matched.slice((savedPage - 1) * savedPageSize, savedPage * savedPageSize);
    if (!slice.length) {
      savedResults.replaceChildren(
        h('div', { class:'empty qa-saved-empty' },
          term ? t("没有符合筛选条件的分析记录") : t("当前日期范围内还没有已保存的分析记录。"),
          !term && h('div', { class:'qa-saved-empty-actions' },
            h('button', { type:'button', class:'btn small', onclick:() => switchView('rules') }, t("回到规则筛选")))));
      return;
    }
    const nodes = slice.map((item) => {
      const index = Math.max(0, matchingGoal(item, term));
      const goal = item.goals?.[index];
      const title = (term ? goal?.name : item.goals?.map((g) => g.name).join(' · ')) || t("未识别到用户任务");
      const statusText = goal && (term || item.goals?.length === 1) ? assessmentStatus(goal.status) : '';
      const message = goal?.main?.[0] ?? item.seqs?.[0];
      const href = historyHref(range, { run:item.id, goal:index || '', message });
      return h('a', { class:'qa-saved-item', href },
        h('div', { class:'qa-saved-main' },
          h('div', { class:'qa-meta' },
            h('b', {}, ids(item.seqs)),
            h('span', {}, time(item.createdAt, { date:true })),
            h('span', { class:'chip' }, t("{0} 个用户目标", item.goals?.length ?? 0)),
            statusText && h('span', { class:'th-outcome-label ' + goal.status }, statusText)),
          h('div', { class:'qa-saved-title' }, title),
          goal?.issue && h('div', { class:'th-list-issue' }, goal.issue)),
        h('span', { class:'qa-saved-open' }, t("查看历程 ›")));
    });
    if (pages > 1) {
      const goSaved = (n) => { savedPage = n; drawSaved(); savedSection.scrollIntoView?.({ block:'start' }); };
      nodes.push(h('div', { class:'panel-foot qa-pages' },
        h('button', { class:'btn small', type:'button', disabled:savedPage === 1, onclick:() => goSaved(savedPage - 1) }, t("上一页")),
        savedPage + ' / ' + pages,
        h('button', { class:'btn small', type:'button', disabled:savedPage === pages, onclick:() => goSaved(savedPage + 1) }, t("下一页"))));
    }
    savedResults.replaceChildren(...nodes);
  }
  function choose(key) {
    selected = selected === key ? 'all' : key;
    page = 1;
    search.value = '';
    drawTree();
    drawRows();
    if (queue.getBoundingClientRect().top > window.innerHeight - 110 || queue.getBoundingClientRect().top < 0) queue.scrollIntoView({ block:'start' });
  }
  const button = (key, cls, ...content) => h('button', { class: cls, type:'button',
    'aria-pressed':String(selected === key), onclick:() => choose(key) }, ...content);
  function drawTree() {
    switches.replaceChildren(h('div',{class:'seg-pill'},['all','priority','feedbackAll','overlap','controls','audit'].map((key) =>
        button(key,selected === key ? 'active' : '', names[key] + '  ' + number(counts[key] ?? 0)))),
        h('span',{class:'muted'},selected === 'audit' ? t("从其余未命中规则的消息中抽取最多 {0} 条，检查有没有漏掉的问题。",number(auditLimit)) :
          selected === 'feedbackAll' ? t("把可能的反馈和催问放在一起，方便查看之前的请求和回复。") :
          selected === 'controls' ? t("按渠道、会话类型、话题、发送者类型和派发情况匹配，未预设正确。") :
          t("重点消息包含跨任务再派、退回、缺决策告警、回复被拦截后仍缺决策及话题拦截。")));

    const branches = tree.filter((g) => g.count || showEmpty).map((group) => {
      const max = Math.max(1,group.count);
      const active = group.id === selected || group.rules.some((r) => r.key === selected);
      return h('div', { class:'qa-branch qa-' + group.id + (active ? ' qa-active' : '') },
        button(group.id,'qa-node qa-group', h('span',{},names[group.id]),h('b',{},number(group.count))),
        h('div',{ class:'qa-leaves' },group.rules.filter((r) => r.count || showEmpty).map(({ key,count }) =>
          h('div', { class:'qa-leaf' }, button(key,'qa-node qa-rule'+(semanticRules.has(key) ? ' qa-clue':''),
            h('span',{},names[key]), h('i',{},h('i',{ style:'width:' + (count/max*100) + '%' })),
            h('b',{}, available(key) ? number(count) : t("缺少记录")))))));
    });
    const show = h('input',{ type:'checkbox', checked:showEmpty, onchange:(e) => {
      showEmpty = e.target.checked;
      if (!showEmpty && !counts[selected]) selected = 'all';
      drawTree(); drawRows();
    }});
    const address = data.coverage?.address;
    panel.replaceChildren(
      h('div',{ class:'panel-head' },h('div',{ class:'qa-heading' },h('h2',{},t("规则筛选")),
        h('span',{ class:'muted' },t("命中 {0} / {1} 条规则",rules.filter((r) => r.count).length,rules.length)),
        h('span',{class:'qa-key'},t("实线有明确记录，虚线需结合对话判断"))),
      h('label',{},show,t("显示未命中规则"))),
      h('div',{ class:'qa-tree' },
        h('div',{ class:'qa-root' },
          h('div',{ class:'qa-total'},t("新消息"), h('strong', {},number(data.messages))),
          h('div',{ class:'qa-funnel', 'aria-hidden':true }),
          button('all','qa-hit',names.all,h('strong',{},number(hitCount)),data.messages > 0 ?
            h('span',{},t("占消息 {0}%",(hitCount/data.messages*100).toFixed(2))) : null)),
        branches.length ? h('div',{ class:'qa-branches' },branches) : h('div',{ class:'empty' },t("当前时间范围没有规则命中"))),
      h('div',{ class:'panel-foot qa-note' },
        h('span',{},t("点选分类或规则查看消息。各节点按消息去重，可同时命中多条规则。")),
        h('span',{},t("交给 Worker {0} 条 · 提醒补决策 {1} 条",number(data.assigned),number(data.reminded)))),
      address && h('details',{class:'qa-coverage'},
        h('summary',{},t("能确定用户在跟谁说话吗？"),' · ',t("{0} 条无法确定",number(address.unknown))),
        h('p',{},t("群内用户消息中，{0} 条直接记录了提及或回复的对象，{1} 条根据旧版消息标记判断，{2} 条无法确定。这可能让我们漏掉部分反馈。",number(address.recorded),number(address.legacy),number(address.unknown)))));
  }
  function filtered() {
    const needle = search.value.trim().toLowerCase();
    return samples.filter((row) => matchesRule(row,selected)
      && (!needle || ['#'+row.seq,row.name,row.chat,row.text].some((s) => s?.toLowerCase().includes(needle))));
  }
  function card(row) {
    const context = reviewSelectionHref({connector:row.connector,chat:row.chat,view:'all'},null,row);
    const color = key => 'qa-' + ruleGroup(key);
    const flags = rules.filter(({key}) => Object.hasOwn(row.flags,key));
    const journey = journeyHref(row);
    const shared = row.flags.sharedMention?.seq;
    const later = row.flags.blockedReply?.later ?? row.flags.unanswered?.later;
    const task = Object.values(row.flags).find((v) => v?.task && v.round);
    return h('article',{ class:'qa-case' },
      h('div',{class:'qa-case-body'},
        h('div',{ class:'qa-meta' },h('b',{},'#'+row.seq),h('span',{},time(row.received,{date:true})), h('span',{},row.name || row.chat),
          row.threaded ? h('span',{class:'chip'},t("话题")) : null),
        h('a',{ class:'qa-preview',href:journey },row.text || t("任务历程")),
        flags.map(({key}) => h('div',{ class:'qa-reason '+color(key) },
          h('button',{class:'qa-badge',onclick:() => choose(key)},names[key]),explain(key,row.flags[key]))),
        shared && h('a',{class:'qa-link',href:'#/activity/'+shared},t("查看关联输入 #{0}",shared)),
        later && h('a',{class:'qa-link',href:'#/activity/'+later},t("同轮另有回复，查看消息 #{0}",later)),
        row.audit && h('span',{class:'muted'},names.audit),
        row.controlFor && h('div',{class:'muted'},t("与 #{0} 匹配的未命中样本",row.controlFor))),
      h('div',{class:'qa-actions'},
        h('a',{class:'qa-journey',href:journey},t("任务历程")),
        row.chat && h('a',{href:context},t("原会话")),
        task && h('a',{href:'#/task-history/task/'+encodeURIComponent(task.task)+'/'+encodeURIComponent(task.round)},task.task+' · '+t("第 {0} 轮",task.round)),
        row.trace && h('a',{href:'#/activity/'+row.seq},t("看轨迹"))));
  }
  function drawRows(initial = false) {
    const rows = filtered();
    const pages = Math.max(1,Math.ceil(rows.length/size));
    page = Math.min(pages,page);
    const go = (n) => { page=n; drawRows(); queue.scrollIntoView({block:'start'}); };
    heading.replaceChildren(h('h2',{},names[selected]),h('span',{class:'chip'},t("{0} 条消息",rows.length)),
      ...(rules.some(r=>r.key === selected) ? [h('span',{class:'muted'},
        semanticRules.has(selected) ? t("可能命中，请结合对话确认") : t("有记录，需核实是否影响用户"))] : []),
      ...(selected !== 'all' || search.value ? [button('all','qa-reset',t("清除筛选"))] : []));
    const hint = ruleHint(selected);
    results.replaceChildren(...(hint ? [h('div',{class:'panel-foot'},hint)] : []),
      ...rows.slice((page-1)*size,page*size).map(card));
    if (!rows.length) results.append(h('div',{class:'empty'},!available(selected) ? t("该时间范围缺少判断这条规则所需的记录。") :
      t("没有符合筛选条件的消息")));
    if (pages > 1) results.append(h('div',{class:'panel-foot qa-pages'},
      h('button',{class:'btn small',disabled:page === 1,onclick:() => go(page-1)},t("上一页")),
      page+' / '+pages,h('button',{class:'btn small',disabled:page === pages,onclick:() => go(page+1)},t("下一页"))));
    if (!initial || query.has('page')) updateUrl();
  }
  search.addEventListener('input',() => { page=1; drawRows(); });
  savedSearch.addEventListener('input',() => { savedPage=1; drawSaved(); updateUrl(); });
  queue.append(h('div',{class:'panel-head'},heading,search),results);
  savedSection.append(h('div',{class:'panel-head'},savedHeading,savedSearch),savedResults);
  drawTree();
  drawRows(true);
  if (hasSavedTab) {
    drawViewBar();
    drawSaved();
  }
  return [head,h('div',{class:'qa num'},viewBar,rulesSection,hasSavedTab ? savedSection : null)];
}
