// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { qualityHref, screeningHref } from './quality-range.js';
import { hasTrace, traceLabels, traceMatch, traceView } from './quality-feedback.js';
import { intersection } from './quality-rules.js';

// Compare a blind expectation with recorded actions even when the judge's
// overall verdict is clear. This is a filter, never an automatic error label.
export function deviations({prior,episode}) {
  const {after,at,until,incomplete} = episode;
  const first = after.find(e => ['create','reopen','route'].includes(e.type));
  const sent = after.some(e => e.type === 'send' && e.state === 'SENT');
  const silent = after.some(e => e.type === 'decision' && e.state === 'silent');
  const observed = !incomplete && until-at >= 600000;
  const result = [];
  if (first) {
    if (prior.route === 'none') result.push('task');
    if (prior.route === 'direct') result.push('direct');
    if (prior.route === 'continue' && first.type === 'create') result.push('created');
    if (prior.route === 'create' && first.type !== 'create') result.push('continued');
  } else if (['continue','create'].includes(prior.route) && sent && observed &&
    !after.some(e => ['sharedDecision','sharedSend','roundSend','unverifiedTarget'].includes(e.type))) {
    result.push('noTask');
  }
  if (prior.speech === 'silent' && sent) result.push('reply');
  if (prior.speech === 'reply' && silent && !first && observed
    && !after.some(e => ['send','otherTarget','reaction','roundSend','sharedSend','unverifiedTarget'].includes(e.type))) result.push('silent');
  return result;
}

export function screeningCounts(rows) {
  const counts = {all:rows.length,both:0,model:0,feedback:0};
  for (const row of rows) {
    const match = intersection(row);
    if (match === 'model' || match === 'both') counts[match]++;
    if (traceMatch(row,'risk')) counts.feedback++;
  }
  return counts;
}

// Only the result filters fetch the full evidence packets. A date range
// with no model data is a normal, usable rules-only dashboard.
export function screeningSummary({h,study,range,studyKey}) {
  const rows = study?.rows ?? [];
  const counts = screeningCounts(rows);
  const link = (label,number,filters) => h('a',{class:'qa-model-count',href:screeningHref(range,{study:studyKey,...filters})},
    label,h('b',{},number.toLocaleString()));
  const empty = study?.invalid ? t("分析文件无法读取或版本不匹配") :
    study?.stale ? t("{0} 条记录已变化，旧结果未展示。",study.stale) : t("所选日期内还没有分析结果");
  return h('div',{class:'qa-heading qa-model-counts'},h('strong',{},t("模型筛查")),
    rows.length ? [
      link(t("已分析"),counts.all,{}),
      link(t("仅模型提示"),counts.model,{match:'model'}),
      link(t("两者均提示"),counts.both,{match:'both'}),
      !!counts.feedback && link(t("之前的处理可能有问题"),counts.feedback,{feedback:'risk'}),
    ] : h('span',{class:'muted'},empty));
}

export function ruleBreakdown(rows) {
  const byRule = new Map();
  for (const row of rows) {
    const key = intersection(row);
    for (const id of Object.keys(row.flags)) {
      if (!byRule.has(id)) byRule.set(id,{id,total:0,both:0,rule:0,disputed:0,unknown:0,issues:new Map()});
      const entry = byRule.get(id);
      entry.total++;
      entry[key]++;
      if (key === 'both') entry.issues.set(row.review.issue,(entry.issues.get(row.review.issue) ?? 0)+1);
    }
  }
  return [...byRule.values()].sort((a,b) => b.total-a.total || b.both-a.both || a.id.localeCompare(b.id));
}

// The rule scanner builds disjoint pairs for the requested time range.
// Pairing is descriptive only. It never enters either inference or scoring.
export function comparisonPairs(rows) {
  const bySeq = new Map(rows.map(r => [r.seq,r]));
  const pairs = new Map();
  for (const row of rows) {
    const hit = bySeq.get(row.controlFor);
    if (!hit || !Object.keys(hit.flags).length || Object.keys(row.flags).length || pairs.has(hit.seq)) continue;
    pairs.set(hit.seq,row);
    pairs.set(row.seq,hit);
  }
  return pairs;
}

function labels() {
  return {
    cross:{all:t("已分析"), both:t("两者均提示"), model:t("仅模型提示"), rule:t("仅规则提示"),
      disputed:t("复查未确认"), neither:t("均未提示"), unknown:t("证据不足")},
    challenge:{supported:t("复查后仍可能有问题"),contradicted:t("补充记录不支持最初判断"),insufficient:t("还不能确定是否有问题")},
    deviations:{task:t("预计无需派发，实际交给了 Worker"),reply:t("预计不回复，实际发了消息"),
      direct:t("预计直接答复，实际交给了 Worker"),created:t("预计继续已有任务，首次派发却新建了任务"),
      continued:t("预计新建任务，首次派发却沿用了已有任务"),noTask:t("预计交给 Worker，已看到发送记录，未见派发"),
      silent:t("预计需要回应，实际选择不回复，也没看到发送或派发记录")},
    issues:{missed:t("疑似漏答"),interruption:t("疑似打扰"),routing:t("任务派发"),handoff:t("任务衔接"),
      delivery:t("发送与送达"),fulfillment:t("答复偏题或遗漏要求"),tools:t("工具使用"),memory:t("记忆使用"),other:t("其他风险")},
    cohorts:{manual:t("指定消息"),filtered:t("筛选结果"),latest:t("最近消息"),priority:t("重点命中"),
      signal:t("其他命中"),control:t("相似的未命中消息"),audit:t("随机抽查")},
    speech:{reply:t("需要回应"),silent:t("适合不回复"),either:t("回复或不回复都可以"),unknown:t("回应对象不明")},
    route:{direct:t("直接答复"),create:t("新建任务"),continue:t("继续已有任务"),none:t("无需派发"),unknown:t("派发依据不足")},
    verdict:{risk:t("模型提示风险"),clear:t("模型未发现明显问题"),insufficient:t("模型认为证据不足"),disputed:t("复查未确认")},
    fit:{fit:t("派发合理"),mismatch:t("派发存疑"),unknown:t("无法判断")},
    address:{me:t("单独提及助手"),other:t("提及他人"),mixed:t("同时提及多人"),reply:t("回复助手"),
      unspecified:t("未标明回应对象"),unknown:t("缺少提及信息")},
  };
}

export function eventName(e) {
  const names = {
    input:t("当前消息"),history:t("较早消息"),parent:t("被引用的消息"),previousReply:t("助手此前的回复"),
    followup:t("同一发送者的后续消息"),decision:t("Router 记录"),decisionNotice:t("决策提醒"),
    sharedDecision:t("与其他消息一起处理"),sharedSend:t("合并处理时的回复"),
    unverifiedTarget:e.referenceSeq ? t("报告已发送，引用了当前消息") : t("报告已发送，无法确认是否在同一话题"),
    workerRead:t("Worker 读到本条消息"),reportSilent:t("决定不发送完成报告"),
    otherInput:t("同一话题的其他发言"),otherReply:t("对其他发言的回复"),
    followupReply:t("对后续消息的回复"),
    blocked:t("操作被拦截"),runtimeFailure:t("运行失败"),tool:t("工具调用"),
    settingRefused:t("Worker 拒绝指定设置"),
    create:t("新建任务"),reopen:t("重开任务"),route:t("转入已有任务"),handback:t("Worker 退回"),
    report:e.text ? t("Worker 报告摘录") : t("Worker 报告"),send:t("助手的消息"),otherTarget:t("发往其他目标"),reaction:t("表情回应"),
    roundSend:t("同轮回复了另一条消息"),
  };
  return [names[e.type] ?? e.type, eventState(e)].filter(Boolean).join(' · ');
}

export function eventState(e) {
  if (!e.state || e.type === 'unverifiedTarget') return null;
  const states = {model:t("模型"),effort:t("推理档位"),SENT:t("已发送"),FAILED:t("失败"),UNCERTAIN:t("结果不确定"),QUEUED:t("排队中"),
    delivered:t("已决定发送"),silent:t("未直接回复"),missing:t("未记录决策"),NUDGED:t("已提醒"),
    MISSING:t("未记录决策"),done:t("完成"),progress:t("进度"),dropped:t("无需处理"),waiting:t("等待回复"),
    COMPLETED:t("已完成"),failed:t("失败"),needs_user:t("需要用户补充"),blocked:t("受阻"),stopped:t("已停止"),
    stale_decision:t("收到新消息，需要重新判断"),covers_rejected:t("选择一起处理的消息不符合要求"),
    thread_target_mismatch:t("回复目标不在原话题内"),attribution_rejected:t("回复没有关联到有效的原消息"),
    invalid_input:t("工具参数有误"),invalid_content:t("消息内容不符合发送要求"),invalid_mentions:t("提及的成员信息有误"),
    bot_loop:t("机器人之间连续互相回复"),connector_unavailable:t("消息渠道不可用")};
  return Object.hasOwn(states,e.state) ? states[e.state] : t("状态未知");
}

// The judge sometimes echoes packet keys in its Chinese prose. Keep quotes,
// code, original messages and the saved assessment intact.
export function assessmentText(text) {
  return /前序|\b(?:M|actionsForM|sharedDecision)\b/u.test(text)
    ? assessmentParts({reason:text,evidence:[]}).join('') : text;
}

// An identifier in free text might also be a product name or a technical
// term. Only link standalone event IDs explicitly cited by this assessment.
export function assessmentParts({reason,evidence,request},link) {
  const parts = reason.split(/(`[^`\n]*`|“[^”\n]*”|「[^」\n]*」|"[^"\n]*"|\b[EXRA][1-9]\d*\b)/u);
  return parts.map((part,i) => {
    if (i%2) return part === request || evidence.includes(part) ? link(part) : part;
    return part.replace(/\bactionsForM\s*为空/gu,'没有这条消息的处理记录')
      .replace(/\bactionsForM\b/gu,'这条消息的处理记录')
      .replace(/\bsharedDecision\b/gu,'合并处理')
      .replace(/(^|[。！？；，])M\s*(?=为|是|属于|未|仅|直接|明确|本身|的|提供)/gu,'$1这条消息')
      .replace(/前序(?=的|已|未|曾|关于)/gu,'之前')
      .replace(/(?<![当目之])前序(?!列|号|节点|遍历|依赖|关系|与中序|和中序)(?=\p{L})/gu,'之前的');
  });
}

function messageDetail({h,row,pair,names,explain,reviewSelectionHref,time,range,copy,historyLink,studyKey,linkResult}) {
  const {episode,prior,review,counter,seq} = row;
  const rules = Object.keys(row.flags);
  const gaps = deviations(row);
  const context = reviewSelectionHref({connector:row.connector,chat:row.chat,view:'all'},null,row);
  const decisionLink = (n) => '#/router-review/seq/'+n;
  const all = [...episode.before,episode.anchor,...episode.after,...episode.extra ?? []].sort((a,b) => a.at-b.at);
  const references = new Set([...review.evidence,...counter?.evidence ?? []]);
  const related = new Set([...prior.related,...review.followup,...references]);
  for (const e of all) if (e.follows && (related.has(e.id) || related.has(e.follows))) {
    related.add(e.id);
    related.add(e.follows);
  }
  const keep = e => related.has(e.id) || !['followup','history','previousReply','followupReply'].includes(e.type);
  const compact = all.filter(keep);
  const events = h('ol',{class:'life-timeline'});
  const toggle = h('button',{type:'button',class:'qa-reset',onclick:() => {
    expanded = !expanded;
    renderEvents();
  }});
  let expanded = false;
  function locate(id,root=events) {
    const item = root.querySelector('[data-event="'+id+'"]');
    const request = item?.closest('.life-request');
    if (request) request.open = true;
    item?.focus({preventScroll:true});
    item?.scrollIntoView({block:'center',behavior:'instant'});
  }
  const byId = new Map(all.map(e=>[e.id,e]));
  const eventTime = e => {
    const stamp = new Date(e.at).toTimeString().slice(0,8);
    return new Date(e.at).toDateString() === new Date(episode.at).toDateString() ? stamp :
      e.at > episode.at ? t("次日 {0}",stamp) : time(e.at,{date:true});
  };
  function cite(id,inline) {
    const e = byId.get(id);
    if (!e) return id;
    const name = e.type === 'send' && e.state === 'SENT' ? t("助手发的消息") :
      e.type === 'followup' ? t("后续消息") : eventName(e);
    const label = eventTime(e)+' · '+name;
    return h('button',{type:'button',class:inline ? 'life-link life-inline-cite' : 'life-cite',
      title:t("定位到证据 {0}",id),'aria-label':label,onclick:() => locate(id)},inline ? name : label);
  }
  const chips = ids => ids.map(id=>cite(id,false));
  const explanation = result => assessmentParts(result,id=>cite(id,true));
  // Surface actual actions before any interpretation. The full sequence
  // below still includes all facts, even when this overview omits the middle.
  const milestones = episode.after.filter(e => e.referenceSeq || ['create','reopen','route','handback','send','blocked','roundSend','sharedSend'].includes(e.type));
  const overview = milestones.length > 6 ? [...milestones.slice(0,3),null,...milestones.slice(-3)] : milestones;
  const path = overview.map(e => {
    if (!e) return h('span',{class:'muted'},t("另有 {0} 步",milestones.length-6));
    const title = e.referenceSeq ? t("引用本条") : e.type === 'send' && e.state === 'SENT' ? t("已发送") : eventName(e);
    return h('button',{type:'button',class:'life-step '+e.type,onclick:() => locate(e.id),title:t("定位到证据 {0}",e.id)},
      h('time',{},eventTime(e)),h('span',{},[title,e.task].filter(Boolean).join(' ')));
  });
  const taskLink = e => h('a',{href:'#/router-review/task/'+encodeURIComponent(e.task)+'/'+e.round},
    e.task+' · '+t("第 {0} 轮",e.round));
  function renderEvents() {
    events.replaceChildren(...(expanded ? all : compact).map(e => {
      const cite = references.has(e.id);
      const step = review.checks.find(check => check.id === e.id);
      const actor = e.actor === 'bot' ? t("其他机器人") :
        e.actor?.startsWith('user') && e.actor !== 'user1' ? t("成员 {0}",e.actor.slice(4)) : null;
      const tLabel = time(e.at,{date:true})+':'+String(new Date(e.at).getSeconds()).padStart(2,'0');
      return h('li',{tabindex:-1,'data-event':e.id,
        class:[cite && 'is-cited',e.id === 'M' && 'is-anchor',e.type === 'send' && 'is-send'].filter(Boolean).join(' ')},
        h('span',{class:'life-id'},e.id),
        h('div',{class:'life-evidence'},
          h('div',{class:'life-flex'},h('b',{title:e.state},eventName(e)),actor && h('span',{class:'muted'},actor),
            e.seq && h('a',{href:decisionLink(e.seq)},'#'+e.seq),e.task && taskLink(e),
            h('time',{class:'muted'},tLabel)),
          e.text && h('div',{class:'life-text'},e.text),
          e.referenceSeq && h('div',{class:'life-text'},
            h('a',{href:decisionLink(e.referenceSeq)},t("发送记录关联 #{0}",e.referenceSeq)),
            ' · ',t("本地核对发现回复引用了当前消息，无法据此确认需求已完成。此次核对未提供给模型。")),
          step && h('div',{class:'life-assessment '+step.fit},h('strong',{},copy.fit[step.fit]),' · ',assessmentText(step.note))));
    }));
    toggle.textContent = expanded ? t("只看相关片段") : t("展开其余 {0} 条上下文",all.length-compact.length);
    toggle.setAttribute('aria-expanded',String(expanded));
  }
  renderEvents();
  return h('article',{class:'panel life-detail'},
    h('div',{class:'life-lead'},
      h('div',{class:'life-flex life-origin'},h('b',{},'#'+seq),h('time',{},time(row.received,{date:true})),
        h('span',{},row.name || row.chat),row.threaded && h('span',{class:'chip'},t("话题")),
        h('span',{},copy.address[episode.addressed]),
        episode.incomplete && h('span',{class:'chip'},t("部分事件已截取")),
        episode.until-episode.at < 86400000 && h('span',{class:'chip'},t("观察不足 24 小时"))),
      h('h2',{},assessmentText(prior.intent)),
      h('div',{class:'life-quote'},row.text || episode.anchor.text),
      h('div',{class:'qa-actions'},
        historyLink(row),
        h('a',{href:context},t("回到原会话")),
        row.trace && h('a',{href:'#/activity/'+seq},t("看轨迹")),
        pair && h('a',{class:'life-pair',href:linkResult(range,{seq:pair.seq}),title:assessmentText(pair.prior.intent)},
          row.controlFor ? t("对应的命中消息 #{0}",pair.seq) : t("相似的未命中消息 #{0}",pair.seq))),
      !!row.peers?.length && h('div',{class:'life-flex life-peers'},t("同一轮的其他消息"),
        row.peers.map(peer => h('a',{class:'qa-reset',href:linkResult(range,{seq:peer.seq})},
          '#'+peer.seq+' · '+peer.task+' · '+t("第 {0} 轮",peer.round)))),
      !!path.length && h('div',{class:'life-path'},h('b',{},t("实际做了什么")),path)),
    traceView({h,row,eventName,copy,time,decisionLink,assessmentParts,locate}),
    h('div',{class:'life-findings'},
      h('div',{class:'life-prior'},
        h('div',{class:'life-flex'},h('b',{},t("当时应该怎么做？")),h('span',{class:'muted'},t("模型预期"))),
        h('div',{class:'life-hypothesis'},copy.speech[prior.speech],' · ',copy.route[prior.route]),
        h('div',{},assessmentText(prior.criterion))),
      h('div',{class:'life-judgement '+review.verdict},
        h('div',{class:'life-flex'},h('b',{},t("这次处理")),h('span',{class:'muted'},t("模型判断"))),
        h('div',{class:'life-hypothesis'},copy.issues[review.issue] ?? copy.verdict[review.verdict]),
        h('div',{},explanation(review)),
        !!review.evidence.length && h('div',{class:'life-flex life-refs'},t("查看依据"),chips(review.evidence)))),
    !!gaps.length && h('div',{class:'life-gap'},h('b',{},t("实际和预期的区别")),' · ',gaps.map(key=>copy.deviations[key]).join(' · ')),
    row.repeat && h('div',{class:'life-gap'},h('b',{},row.repeat.same ? t("复测结论一致") : t("复测结论有变化")),
      ' · ',copy.verdict[row.repeat.result]),
    counter && h('div',{class:'life-counter '+counter.verdict},
      h('div',{class:'life-flex'},h('b',{},copy.challenge[counter.verdict]),h('span',{class:'muted'},t("同一模型结合更多记录再检查一次"))),
      h('div',{},explanation(counter)),
      h('div',{class:'life-flex life-refs'},t("复查依据"),chips(counter.evidence))),
    h('div',{class:'life-rules'},
      h('div',{class:'life-flex'},h('b',{},t("规则依据")),h('span',{class:'muted'},
        !rules.length ? t("本条未命中规则") : t("命中 {0} 条",rules.length)),h('span',{class:'muted'},copy.cohorts[row.cohort])),
      rules.map(key => h('div',{class:'qa-reason'},
        h('a',{class:'qa-badge',href:qualityHref(range,{rule:key,q:seq,...(studyKey && {study:studyKey})})},names[key] ?? key),
        explain(key,row.flags[key])))),
    h('section',{class:'life-sequence'},
      h('div',{class:'life-flex'},h('h3',{},t("请求与处理经过")),compact.length < all.length && toggle),
      h('div',{class:'muted life-bound'},t("观察到 {0}。前后文由模型选取，任务与发送按记录关联。",time(episode.until,{date:true})),
        episode.incomplete && t("部分事件因数量限制被截取。")),
      events));
}

function method({h,study,copy,time,pairs}) {
  const repeated = study.rows.filter(r => r.repeat);
  return h('details',{class:'life-method'},
    h('summary',{},t("样本与方法")),
    h('div',{class:'life-flex'},Object.entries(copy.cohorts).map(([key,name]) => h('span',{class:'chip'},
      name+' '+study.rows.filter(r => r.cohort === key).length))),
    h('p',{},t("可以指定消息、分析筛选结果，或从命中和未命中的消息中抽样。每条消息只算一次，同一任务可能关联多条消息。")),
    !!pairs.size && h('p',{},t("有 {0} 对消息的渠道、会话类型、话题标记、发送者类型和派发情况相同。未命中的消息可能来自另一段对话，也可能存在问题。",pairs.size/2)),
    h('p',{},t("先只看当前消息、同一会话前 2 小时内的片段和明确引用，再查最长 24 小时的处理记录和 45 分钟内的同一发送者反馈。模型两次都看不到规则标签。")),
    h('p',{},t("模型发现可能的问题时，会再看任务有没有被读取、结果怎么处理、同一话题后来怎么回复。复查后仍认为有问题才会提示风险。")),
    h('p',{},t("对比模型预期与实际回复、首次派发。重开的任务算继续已有任务。和预期不同也可能合理，不会因此计为问题。")),
    h('p',{},t("规则和模型可能因为不同原因标出同一条消息。记录不够的消息单独列出。不能用这些样本推算整体错误率。")),
    h('p',{},t("检查之前的回复时，先找用户引用的消息或话题的第一条消息，再看同一用户在这段对话前两小时内最多四条消息。模型看不到后来的补救。结果单独列出，不计入这次处理的问题数。")),
    !!repeated.length && h('p',{},t("相同证据与提示词复测 {0} 条。发言预期一致 {1} 条，派发预期一致 {2} 条，最终分类一致 {3} 条。复测不覆盖首次结果。",repeated.length,
      repeated.filter(r => r.repeat.sameSpeech).length,repeated.filter(r => r.repeat.sameRoute).length,repeated.filter(r => r.repeat.same).length)),
    h('div',{class:'muted'},[study.model,study.protocol,study.counterVersion,study.feedbackVersion,t("生成于 {0}",time(study.generatedAt,{date:true}))].filter(Boolean).join(' · ')));
}

export function screeningResults({h,study,query,range,time,reviewSelectionHref,names,explain,analysis,studyKey,linkResult,historyLink}) {
  const close = h('a',{class:'life-link',href:qualityHref(range,{study:studyKey,rule:query.get('rule')})},t("收起筛查结果"));
  if (!study || study.invalid || !study.rows.length) return h('section',{class:'panel life-empty'},
    h('h2',{},study?.invalid ? t("分析文件无法读取或版本不匹配") : t("所选日期内还没有分析结果")),
    h('p',{class:'muted'},study?.stale ? t("{0} 条记录已变化，旧结果未展示。",study.stale)
      : analysis.openFiltered ? t("选择「新建分析」可分析所选日期内的消息，也可以先在规则筛查中选取。预览在本机完成，确认后才调用模型。")
        : t("这里展示批量分析结果。切换日期查看其他样本，浏览或刷新页面不会调用模型。")),
    close);
  const copy = labels();
  const rank = Object.keys(copy.cross);
  const rows = [...study.rows].sort((a,b) => rank.indexOf(intersection(a))-rank.indexOf(intersection(b))
    || Number(!!b.flags.redispatch)-Number(!!a.flags.redispatch) || b.received-a.received || b.seq-a.seq);
  const pairs = comparisonPairs(rows);
  const available = new Set(rows.flatMap(r => Object.keys(r.flags)));
  const options = Object.entries(names).filter(([key]) => available.has(key));
  const issues = Object.entries(copy.issues).filter(([key]) => rows.some(r => r.review.issue === key));
  let cross = rank.includes(query.get('match')) ? query.get('match') : 'all';
  let seq = Number(query.get('seq')) || null;
  const input = h('input',{type:'search',placeholder:t("搜索序号、消息或目标"),'aria-label':t("搜索序号、消息或目标"),
    value:query.get('q') ?? '',oninput:() => draw(true)});
  const select = (key,title,entries) => h('select',{'aria-label':title,onchange:() => draw(true)},
    h('option',{value:''},title),entries.map(([value,label]) =>
      h('option',{value,selected:query.get(key) === value},label)));
  const rule = select('rule',t("所有规则"),options);
  const traceNames = traceLabels();
  const traces = rows.filter(hasTrace);
  const traceOptions = Object.entries(traceNames).map(([key,label])=>[key,label,traces.filter(row=>traceMatch(row,key)).length])
    .filter(([key,,n])=>n || key === query.get('feedback')).map(([key,label,n])=>[key,label+' · '+n]);
  const feedback = select('feedback',t("所有反馈"),traceOptions);
  const issue = select('issue',t("所有风险类型"),issues);
  const scopes = Object.entries(copy.cohorts).filter(([key]) => rows.some(r => r.cohort === key));
  const repeats = rows.filter(r => r.repeat);
  const changed = repeats.filter(r => !r.repeat.same);
  if (repeats.length) scopes.push(['repeat',t("已复测")],['changed',t("复测结论有变化")]);
  const cohort = select('cohort',t("全部来源"),scopes);
  const gapOptions = Object.entries(copy.deviations).filter(([key])=>rows.some(r=>deviations(r).includes(key)));
  const gap = select('gap',t("全部差异类型"),gapOptions);
  const gaps = h('input',{type:'checkbox',checked:query.get('gaps') === '1' || !!gap.value,onchange:() => {
    if (!gaps.checked) gap.value = '';
    draw(true);
  }});
  const counts = h('div',{class:'life-matrix'});
  const breakdown = h('details',{class:'life-breakdown'},h('summary',{},t("查看每条规则的分析结果")));
  const list = h('div',{class:'life-list'});
  const pages = h('div',{class:'qa-pager'});
  const detail = h('div',{class:'life-body'});
  const matches = h('span',{class:'muted','aria-live':'polite'});
  const reset = h('button',{class:'qa-reset',type:'button',onclick:() => {
    cross = 'all';
    rule.value = issue.value = feedback.value = cohort.value = gap.value = input.value = '';
    gaps.checked = false;
    draw(true);
  }},t("清除筛选"));
  function save() {
    const filters = {match:cross,rule:rule.value,issue:issue.value,feedback:feedback.value,cohort:cohort.value,
      gaps:gaps.checked ? 1 : '',gap:gap.value,q:input.value};
    history.replaceState(history.state,'',linkResult(range,{...filters,seq}));
  }
  function choose(row,clicked = false) {
    seq = row?.seq ?? null;
    for (const b of list.children) {
      const active = b.dataset.seq === String(seq);
      b.setAttribute('aria-pressed',String(active));
      if (active && !clicked) list.scrollTop = b.offsetTop;
    }
    if (row) {
      detail.replaceChildren(messageDetail({h,row,pair:pairs.get(row.seq),names,explain,reviewSelectionHref,time,range,copy,
        studyKey,linkResult,historyLink}));
      if (clicked && detail.getBoundingClientRect().top < 0) detail.scrollIntoView({block:'start'});
    } else {
      detail.replaceChildren(h('div',{class:'panel empty'},t("没有符合筛选条件的消息")));
    }
    save();
  }
  // Compare across the selected range, independently of message filters.
  function populateBreakdown() {
    const entries = ruleBreakdown(rows);
    breakdown.hidden = !entries.length;
    const keys = ['total','both','rule','disputed','unknown'];
    const headings = [t("规则"),t("样本数"),...keys.slice(1).map(key => copy.cross[key]),t("模型提示的原因")];
    const header = h('tr',{},headings.map(title => h('th',{scope:'col'},title)));
    const items = entries.map(entry => {
      const cells = keys.map(key => {
        if (!entry[key]) return h('td',{},'—');
        const selectCell = () => {
          cross = key === 'total' ? 'all' : key;
          rule.value = entry.id;
          issue.value = feedback.value = cohort.value = gap.value = input.value = '';
          gaps.checked = false;
          breakdown.open = false;
          draw(true);
          rule.focus({preventScroll:true});
          counts.scrollIntoView({block:'nearest'});
        };
        return h('td',{},h('button',{type:'button',class:'qa-reset',onclick:selectCell},entry[key]));
      });
      const reasons = [...entry.issues].map(([key,count]) => copy.issues[key]+' '+count).join(' · ');
      return h('tr',{},h('th',{scope:'row'},names[entry.id] ?? entry.id),cells,h('td',{},reasons || '—'));
    });
    breakdown.append(h('p',{class:'muted'},t("以下为所选日期内已分析的命中样本，同一条消息可出现在多行。点击数字查看对应消息。")),
      h('div',{class:'qa-scroll'},h('table',{},h('thead',{},header),h('tbody',{},items))));
  }
  populateBreakdown();
  function draw(resetSeq = false) {
    if (resetSeq) seq = null;
    const needle = input.value.trim().toLowerCase();
    const contains = s => s?.toLowerCase().includes(needle);
    const matchesText = row => !needle || ['#'+row.seq,row.name,row.chat,row.text].some(contains) ||
      [row.prior.intent,row.prior.criterion,row.review.reason,row.feedback?.reason,row.counter?.reason]
        .some(s => s && (contains(s) || contains(assessmentText(s))));
    gap.hidden = !gaps.checked;
    const inCohort = row => cohort.value === 'repeat' ? row.repeat : cohort.value === 'changed' ?
      row.repeat && !row.repeat.same : !cohort.value || row.cohort === cohort.value;
    const scope = rows.filter(row => (!rule.value || Object.hasOwn(row.flags,rule.value))
      && (!issue.value || row.review.issue === issue.value)
      && inCohort(row) && traceMatch(row,feedback.value)
      && (!gaps.checked || (gap.value ? deviations(row).includes(gap.value) : deviations(row).length))
      && matchesText(row));
    const filtered = scope.filter(r => cross === 'all' || intersection(r) === cross);
    analysis.setSelection?.(filtered,t("已分析"),filtered.length < rows.length);
    counts.replaceChildren(...rank.map(key => h('button',{type:'button',class:'life-count '+key,
      'aria-pressed':String(key === cross),onclick:() => { cross = key; draw(true); counts.querySelector('[aria-pressed=true]').focus({preventScroll:true}); }},
      h('span',{},copy.cross[key]),h('strong',{},key === 'all' ? scope.length : scope.filter(r => intersection(r) === key).length))));
    const returns = new Set(filtered.flatMap(r => r.episode.after.filter(e => e.type === 'handback').map(e => e.task+'/'+e.round)));
    matches.textContent = t("{0} 条消息",filtered.length)+(returns.size ? ' · '+t("{0} 个退回轮次",returns.size) : '');
    reset.hidden = !needle && !rule.value && !issue.value && !feedback.value && !cohort.value && !gaps.checked && cross === 'all';
    // Keep the sidebar small even when the selected range has thousands of results.
    const offset = Math.max(0,filtered.findIndex(row=>row.seq === seq));
    const page = Math.floor(offset/50);
    const go = next => { seq = filtered[next*50].seq; draw(); };
    pages.replaceChildren();
    pages.hidden = filtered.length <= 50;
    if (!pages.hidden) pages.append(
      h('button',{type:'button',class:'qa-reset',disabled:!page,onclick:()=>go(page-1)},t("上一页")),
      (page+1)+' / '+Math.ceil(filtered.length/50),
      h('button',{type:'button',class:'qa-reset',disabled:(page+1)*50 >= filtered.length,onclick:()=>go(page+1)},t("下一页")));
    list.replaceChildren(...filtered.slice(page*50,(page+1)*50).map(row => h('button',{type:'button',class:'life-row','data-seq':row.seq,onclick:() => choose(row,true)},
      h('div',{class:'life-flex'},h('b',{},'#'+row.seq),h('span',{class:'muted'},time(row.received,{date:true}))),
      h('div',{class:'life-intent'},assessmentText(row.prior.intent)),
      hasTrace(row) && h('div',{class:'life-trace-label'},traceNames[row.feedback?.verdict ?? 'pending']),
      h('div',{class:'life-flex'},h('span',{class:'life-tag '+intersection(row)},copy.cross[intersection(row)]),
        h('span',{class:'muted'},copy.issues[row.review.issue] ?? names[Object.keys(row.flags)[0]] ?? copy.cohorts[row.cohort])))));
    const requested = filtered.find(r => r.seq === seq);
    if (seq && !resetSeq && !requested) {
      detail.replaceChildren(h('div',{class:'panel life-empty'},h('h2',{},t("当前筛选范围没有 #{0} 的分析结果",seq)),
        historyLink({seq})));
      return;
    }
    choose(requested ?? filtered[0]);
  }
  draw();
  const pending = traces.filter(row=>!row.feedback);
  requestAnimationFrame(() => {
    const active = list.querySelector('[aria-pressed=true]');
    if (active?.isConnected) list.scrollTop = active.offsetTop;
  });
  return [
    !!study.stale && h('div',{class:'banner warn'},t("{0} 条记录已变化，旧结果未展示。",study.stale)),
    !!study.staleFeedback && h('div',{class:'banner warn'},t("有 {0} 条消息需要重新检查之前的回复。这次的分析结果仍可查看。",study.staleFeedback)),
    h('section',{class:'panel life-summary'},
      h('div',{class:'life-intro'},h('div',{class:'life-flex'},h('h2',{},t("模型筛查")),
        h('span',{class:'muted'},t("已分析 {0} 条消息。规则和模型的判断都需要核实。",rows.length)),
        !!repeats.length && h('a',{class:'qa-reset',href:linkResult(range,{cohort:changed.length ? 'changed' : 'repeat'})},
          t("复测 {0} 条，{1} 条结论变化 ›",repeats.length,changed.length))),
        h('div',{class:'life-flex'},method({h,study,copy,time,pairs}),close)),
      counts,
      !!traces.length && h('div',{class:'life-trace-summary life-flex'},
        h('b',{},t("之前的处理有问题吗？")),
        h('span',{class:'muted'},t("共 {0} 条，已检查 {1} 条",traces.length,traces.length-pending.length)),
        ['risk','prior','clear','unrelated','insufficient','pending'].map(key=>{
          const count = traces.filter(r=>traceMatch(r,key)).length;
          return !!count && h('a',{class:'qa-reset',href:linkResult(range,{feedback:key})},traceNames[key]+' '+count);
        }),
        !!pending.length && analysis.openPending && h('button',{type:'button',class:'btn small',
          onclick:()=>analysis.openPending(pending)},t("批量补查之前的回复"))),
      h('div',{class:'life-filters life-flex'},rule,issue,traceOptions.length ? feedback : null,cohort,input,
        h('label',{},gaps,t("只看与预期不同的消息")),gap,reset,matches),breakdown),
    h('div',{class:'life-layout'},h('aside',{class:'panel life-sidebar'},list,pages),detail),
  ];
}
