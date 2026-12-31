// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { formSelect } from './select.js';

export function actorName(actor) {
  return actor==='assistant' ? t("助手") : actor==='bot' ? t("其他机器人") :
    /^u\d+$/.test(actor) ? t("成员 {0}",actor.slice(1)) : t("群成员");
}
export function stamp(ms) {
  const d=new Date(ms);
  const pair=n=>String(n).padStart(2,'0');
  return pair(d.getMonth()+1)+'-'+pair(d.getDate())+' '+[d.getHours(),d.getMinutes(),d.getSeconds()].map(pair).join(':');
}
export function assessmentStatus(status) {
  return {accepted:t("已完成 · 用户已确认"),sent:t("已发送 · 待确认"),ongoing:t("进行中"),withdrawn:t("已终止"),
    unmet:t("未完成"),insufficient:t("无法判断")}[status] ?? t("无法判断");
}

// A delivery receipt only proves that something was sent. It could be a
// progress update. Do not infer goal completion from it or a Worker state.
export function recordedProgress(rows) {
  const actual=rows.filter(row=>!row.background);
  const lastSend=actual.findLast(row=>row.type==='send' && row.role!=='daemon');
  if (lastSend?.state==='SENT') return t("已发送回复，是否完成待核实");
  if (lastSend?.state==='FAILED') return t("最近一次发送失败");
  if (lastSend?.state==='UNCERTAIN') return t("最近一次回复是否送达还不确定");
  if (lastSend) return t("回复尚未发出");
  if (actual.some(row=>row.type==='report')) return t("已有执行报告，尚未核实交付");
  if (actual.some(row=>row.type==='assign')) return t("已派发任务，尚未核实交付");
  return t("尚未核实任务结果");
}

// A reply to a known send can be shown before a review. Only the model
// may determine its relevance and tone after reading the conversation.
export function latestResponse(rows) {
  const sent=new Set(rows.filter(e=>!e.background && e.type==='send' && e.state==='SENT' && e.role!=='daemon').map(e=>e.id));
  return rows.findLast(e=>e.type==='message' && /^u\d+$/.test(e.actor) && e.quotes?.some(id=>sent.has(id)));
}

export function conversationLabel(source,room) {
  return source?.chatType==='p2p' ? t("私聊") : source?.name || t("群聊 {0}",room);
}

function changeLabel(kind) {
  return {request:t("提出要求"),add:t("补充要求"),change:t("修改要求"),withdraw:t("撤回部分要求"),stop:t("叫停整个任务"),
    resume:t("重新开始"),feedback:t("用户反馈"),takeover:t("用户补做"),accept:t("用户确认"),revoke:t("撤销验收"),
    conflict:t("要求有冲突"),context:t("同时发生的对话")}[kind];
}

export function toolLabel({tool,operation=tool,role}) {
  const names={task_route:role==='context'?t("交给 Worker 作参考"):t("转入已有任务"),
    task_create:t("新建任务"),task_reopen:t("重开任务"),
    task_stop:t("叫停任务"),task:role==='context'?t("交给 Worker 作参考"):t("任务操作"),
    create_timer:t("创建定时任务"),list_timers:t("查看定时任务"),cancel_timer:t("取消定时任务"),
    finish_timer_occurrence:t("完成本次定时任务"),list_chats:t("查看会话列表"),list_chat_members:t("查看群成员"),
    list_chat_messages:t("查看聊天消息"),list_thread_messages:t("查看话题消息"),search_messages:t("搜索消息"),
    stay_silent:t("不回复"),reply_message:t("回复消息"),
    send_message:t("发送消息"),notify_owner:t("通知负责人"),message_react:t("表情回应"),react_to_message:t("表情回应")};
  return Object.hasOwn(names,operation)?names[operation]:tool;
}

function deliveryLabel(r) {
  if (r.role==='daemon') return t("系统通知");
  return r.type==='reaction' ? t("表情回应") : r.file ? t("文件") : r.card ? t("卡片") : t("助手回复");
}
function eventState(e) {
  if (!e.state) return null;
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

function deliveryStatus(state) {
  if (state==='FAILED') return t("发送失败");
  if (state==='PENDING') return t("待处理");
  return ['SENT','UNCERTAIN','QUEUED'].includes(state) ? eventState({state}) : t("状态未知");
}

export function factLabel(r) {
  if (r.type==='message') return r.change ? changeLabel(r.change.kind) :
    {related:t("可能相关的原话"),worker:t("同轮关联消息"),quote:t("引用关联消息"),batch:t("同批消息"),parallel:t("穿插对话"),excerpt:t("当时的上下文"),
      shared:t("一起处理的消息"),reply:t("上一条答复的原消息"),replyToSend:t("引用了助手的回复"),
      later:t("后续对话，待核对")}[r.association] ?? t("用户消息");
  if (r.type==='send' || r.type==='reaction') return [deliveryLabel(r),deliveryStatus(r.state)].join(' · ');
  if (r.type==='tool' || r.type==='workerTool') return [r.type==='tool' ? t("Router 调用工具") : t("Worker 调用工具"),toolLabel(r)].join(' · ');
  if (r.type==='result' || r.type==='workerResult') return [toolLabel(r),r.state==='FAILED'?t("调用失败"):t("工具返回")].join(' · ');
  if (r.type==='input' && !r.retained.length) return t("这批输入只保留了消息编号");
  if (r.type==='reportSeen') return r.via==='task_list' ? t("Router 查到了报告摘要") : t("Router 收到报告");
  if (r.type==='report' && r.state==='done') return t("Worker 报告完成");
  const label={report:r.text ? t("Worker 报告摘录") : t("Worker 报告"),blocked:t("操作被拦截"),
    decision:t("Router 记录"),handback:t("Worker 退回")}[r.type];
  if (label) return [label,eventState(r)].filter(Boolean).join(' · ');
  return {input:t("Router 看到消息"),assign:t("Router 派发任务"),context:t("交给 Worker 作参考"),
    seen:t("Worker 读到消息"),work:t("Worker 开始执行"),workEnd:r.state==='failed'?t("Worker 执行报错"):t("Worker 结束执行"),
    finish:r.state==='handed_back'?t("本轮已退回"):r.state==='failed'?t("本轮执行失败"):r.state==='done'?t("本轮执行完成"):t("本轮结束"),
    notice:t("决策提醒"),runtime:t("切换运行时"),refused:t("Worker 拒绝指定设置")}[r.type] ?? r.type;
}

function gapText(code) {
  return {decision:t("截至所选时间，尚未查到 Router 对这条消息的最终处理结果"),tasks:t("缺少派发记录表"),round:t("任务轮次不完整"),scope:t("同轮还有范围外的输入，已隐藏报告正文"),
    report:t("缺少报告记录表"),delivery:t("缺少可核对的交付凭据"),input:t("未找到当时的模型输入"),
    response:t("未见关联回复或派发，是否需要回应仍待核对"),quote:t("未找到引用原文"),card:t("卡片只有标题"),
    permission:t("缺少授权依据")}[code] ?? t("证据不足");
}
function stateTone(r) {
  if (r.background) return 'aside';
  if (['handback','blocked','refused','notice'].includes(r.type) ||
    ['FAILED','failed','UNCERTAIN','handed_back','blocked','needs_user','missing','MISSING'].includes(r.state)) return 'warning';
  if (r.type==='send' || r.type==='reaction') return r.state==='SENT' ? 'sent' : 'step';
  if (r.type==='message') return 'request';
  if (['assign','context','tool','decision'].includes(r.type)) return 'routing';
  if (['work','report','workerTool','finish'].includes(r.type)) return 'working';
  return 'step';
}

// Only link unique receipts of the exact call. Nearby calls may involve
// the same message and task, and an earlier reply may just be context.
export function callReceipts(rows) {
  const index=new Map();
  for (const e of rows) {
    if (!e.decisionActivity || e.background || !['assign','context','send','reaction'].includes(e.type)) continue;
    index.set(e.decisionActivity,index.has(e.decisionActivity) ? null : e);
  }
  return index;
}

function callDuration(e,byId) {
  const call=e.call && byId.get('A'+e.call);
  if (call?.type!=='tool' || call.tool!==e.tool || !(e.at>=call.at)) return;
  const ms=e.at-call.at;
  return ms<1000 ? t("耗时 {0} 毫秒",ms) : t("耗时 {0} 秒",(ms/1000).toFixed(1));
}

export function eventSummary(e,byId) {
  const seqs=e.seqs ?? [];
  const source=seqs.length===1 ? '#'+seqs[0] : seqs.length ? t("{0} 条消息",seqs.length) : '';
  switch (e.type) {
    case 'message': return {title:factLabel(e),detail:(e.sender || actorName(e.actor))+' · #'+e.seq};
    case 'input': {
      const retained=new Set(e.retained);
      const n=seqs.filter(s=>retained.has(s)).length;
      const detail=n===seqs.length || !n ? source : t("保留了 {0}/{1} 条正文",n,seqs.length);
      if (!n) return {title:t("Router 收到输入"),detail,status:t("仅有消息编号"),tone:'warn'};
      return {title:t("Router 收到输入"),detail};
    }
    case 'assign': case 'context': {
      const call=byId.get('A'+e.decisionActivity);
      const routed=call?.type==='tool' && ['task_create','task_route','task_reopen','task'].includes(call.operation ?? call.tool);
      const action=e.type==='context' ? t("仅供参考") : routed ? toolLabel(call) : t("派发任务");
      return {title:'Router → Worker',detail:source,status:action};
    }
    case 'seen': case 'handback': return {title:factLabel(e),detail:source};
    case 'tool': case 'workerTool': case 'result': case 'workerResult': {
      const result=e.type==='result' || e.type==='workerResult';
      const actor=e.type==='tool' || e.type==='result' ? 'Router' : 'Worker';
      const title=actor+' · '+(toolLabel(e) || t("工具调用"));
      const detail=result ? callDuration(e,byId) : source;
      const state=e.state?.toLowerCase();
      if (state==='failed') return {title,detail,status:t("调用失败"),tone:'bad'};
      if (['completed','success','succeeded'].includes(state)) return {title,detail,status:t("调用成功"),tone:'ok'};
      if (result) return {title,detail,status:t("工具返回")};
      return {title,detail,status:!state || state==='running' ? t("发起调用") : t("状态未知")};
    }
    case 'send': case 'reaction': {
      const target=e.target && byId.get('M'+e.target);
      const detail=target?.actor ? t("回复 {0}",target.sender || actorName(target.actor))+' · #'+e.target : e.target && t("回复对象 #{0}",e.target);
      return {title:deliveryLabel(e),status:deliveryStatus(e.state),detail,
        tone:e.state==='SENT' ? 'ok' : e.state==='FAILED' ? 'bad' : 'warn'};
    }
    case 'report': return {title:t("Worker 报告"),status:eventState(e)};
    case 'notice': return {title:t("决策提醒"),status:eventState(e),detail:source};
    case 'blocked': return {title:t("操作被拦截"),status:e.state!=='BLOCKED' && eventState(e),detail:source};
    case 'decision': return {title:t("Router 记录"),status:eventState(e),detail:e.shared ? t("与其他消息一起处理") : source};
    default: return {title:factLabel(e)};
  }
}

const workerEvents=new Set(['seen','work','workEnd','workerTool','workerResult','runtime','refused','report','handback','finish']);
const threadKey=row=>row.room+'/'+(row.thread || 0);
function threadLabel(row) {
  const name=conversationLabel(row.source,row.room);
  return row.thread ? name+' · '+t("话题 {0}",row.thread) : name;
}

export function processLanes(rows,mode='person',agentLabel=t("助手")) {
  const people=new Map(), workers=new Map();
  const agent={id:'agent',label:agentLabel,kind:'agent'};
  const allPeople={id:'people',label:t("会话消息"),kind:'person'};
  const allWorkers={id:'workers',label:'Worker',kind:'worker'};
  const identify=row=>{
    if (row.type==='message') {
      if (mode==='role') {
        people.set(allPeople.id,allPeople);
        return allPeople;
      }
      const byConversation=mode==='room';
      const key=byConversation ? threadKey(row) : row.actor==='unknown' ? 'unknown-'+row.seq : row.actor;
      if (!people.has(key)) people.set(key,{id:'person-'+key,kind:'person',
        label:byConversation ? threadLabel(row) : row.sender || actorName(row.actor)});
      return people.get(key);
    }
    if (!workerEvents.has(row.type) || !row.task) return agent;
    if (mode==='role') {
      workers.set(allWorkers.id,allWorkers);
      return allWorkers;
    }
    if (!workers.has(row.task)) workers.set(row.task,{id:'worker-'+row.task,label:'Worker · '+row.task,kind:'worker'});
    return workers.get(row.task);
  };
  // Align at the precision shown on each card. A repeated lane starts a
  // new band even within the same second, so a later event can never jump
  // above an earlier one. Equal timestamps keep the archive's tie order.
  const bands=[];
  for (const row of [...rows].sort((a,b)=>a.at-b.at)) {
    const lane=identify(row);
    const second=Math.floor(row.at/1000);
    let band=bands.at(-1);
    if (band?.second!==second || band.events.has(lane)) {
      band={day:new Date(row.at).toDateString(),second,events:new Map()};
      bands.push(band);
    }
    band.events.set(lane,row);
  }
  const lanes=[agent,...people.values(),...workers.values()];
  // Let a card occupy the free space until its column is used again. This
  // leaves later events in other columns free to start below its timestamp
  // without waiting for the entire card (or an expanded detail) to end.
  const next=new Map();
  let dayEnd;
  for (let i=bands.length-1;i>=0;i--) {
    const band=bands[i];
    if (band.day!==bands[i+1]?.day) {
      next.clear();
      dayEnd=i+1;
    }
    const columns=band.day===bands[i-1]?.day ? lanes.filter(lane=>band.events.has(lane)) : lanes;
    band.cells=columns.map(lane=>{
      const span=(next.get(lane) ?? dayEnd)-i;
      next.set(lane,i);
      return {lane,span,event:band.events.get(lane)};
    });
  }
  return {lanes,bands};
}

function feedbackLabel(tone) {
  return {positive:t("肯定"),negative:t("不满"),neutral:t("客观反馈")}[tone];
}

export function feedbackSummary(feedback) {
  if (!Array.isArray(feedback)) return t("未评估");
  const tones=new Set(feedback.map(item=>item.tone));
  if (tones.has('negative') && tones.has('positive')) return t("有肯定，也有不满");
  if (tones.has('negative')) return t("有不满");
  if (tones.has('positive')) return t("有肯定");
  return tones.has('neutral') ? t("客观反馈") : t("未见明确表态");
}

// The timeline stays chronological. In the two visible summary slots, put
// the actual acceptance or correction ahead of earlier clarification.
export function featuredFeedback(summary,byId) {
  const voices=(summary.feedback ?? []).filter(v=>byId.has(v.id));
  const cited=new Set(summary.outcome.evidence);
  for (const id of cited) {
    const e=byId.get(id);
    if (e?.change?.kind==='takeover' && !e.background && !voices.some(v=>v.id===id)) {
      voices.push({id,reason:t("用户补做")});
    }
  }
  const rank=v=>cited.has(v.id) && ['takeover','accept'].includes(byId.get(v.id).change?.kind)
    ? 0 : v.tone==='neutral' ? 2 : 1;
  return voices.sort((a,b)=>rank(a)-rank(b));
}

export function messageHref(reviewSelectionHref, message) {
  const {source,seq}=message;
  if (!source) return '#/router-review';
  return reviewSelectionHref({view:source.thread?'thread':'main',thread:source.thread,
    connector:source.connector,chat:source.chat},null,{seq,at:source.at});
}

// Only link inputs actually present in this timeline. A batch can have
// several origins. Picking the first would open the wrong conversation.
export function eventMessages(byId,event) {
  if (event.type==='message') return [event];
  return [...new Set(event.seqs)].map(seq=>byId.get('M'+seq)).filter(Boolean);
}

// The timeline owns all record navigation. The overview only presents the
// reviewed data and passes the exact event id back to that same timeline.
const symbols={
  outcome:'M5 21V4m0 1c5-4 9 4 15 0v10c-6 4-10-4-15 0',
  feedback:'M6 18H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 3zM8 9h8m-8 4h5',
  risk:'M10.4 4.5a1.85 1.85 0 0 1 3.2 0l8 13.5a1.8 1.8 0 0 1-1.6 2.7H4A1.8 1.8 0 0 1 2.4 18zM12 9v4m0 3.5v.1',
  check:'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9zM8 12l3 3 5-6',
  repair:'M4 11a8 8 0 1 1 2 6M4 5v6h6m-1 2 2 2 5-5',
  cost:'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9zM12 7v5l3 2',
  missing:'M20 11a8 8 0 1 1-16 0 8 8 0 1 1 16 0zm-2 6 4 4M12 8v3m0 3v.1',
};
function symbol(name) {
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  path.setAttribute('d',symbols[name]);
  svg.append(path);
  return svg;
}

function eventTime(h,e) {
  const date=new Date(e.at);
  const clock=stamp(e.at);
  return h('time',{datetime:date.toISOString(),title:clock+'.'+String(date.getMilliseconds()).padStart(3,'0')},clock.slice(-8));
}

function drawFindings({h,summary,actions,checks,byId,go,verdicts,sources}) {
  const risks=actions.filter(e=>checks.get(e.id).verdict==='risk');
  const uncertain=actions.filter(e=>checks.get(e.id).verdict==='insufficient');
  const skipped=uncertain.filter(e=>checks.get(e.id).skipped).length;
  const labels={first:t("最早的偏差"),repair:t("补救结果"),cost:t("额外成本"),missing:t("缺少的依据")};
  const omitted=Object.keys(labels).filter(key=>summary.omitted?.includes(key)).map(key=>labels[key]);
  const problems=!!(summary.first || risks.length || summary.status==='unmet');
  const missing=!!(summary.missing || uncertain.length || omitted.length || summary.status==='insufficient');
  const voices=featuredFeedback(summary,byId);
  const tone=voices.some(v=>v.tone==='negative')?'negative':voices.some(v=>v.tone==='positive')?'positive':'';
  const heading=(icon,label,...extra)=>h('h3',{class:'th-caption'},symbol(icon),label,...extra);
  function statement(icon,topic,part) {
    if (!part) return;
    return h('section',{class:'th-note th-'+icon},
      heading(icon,topic),h('p',{},part.text),sources(part,topic));
  }
  function voice(v) {
    const e=byId.get(v.id);
    return h('div',{class:'th-voice'},
      h('button',{type:'button',class:'th-quote',onclick:go(e),title:t("定位到消息 #{0}",e.seq)},
        e.text && h('span',{class:'th-quote-text'},e.text),
        h('span',{class:'th-speaker'},(e.sender || actorName(e.actor)),' · ',eventTime(h,e),
          voices.length>1 && v.tone && h('span',{class:'th-signal '+v.tone},feedbackLabel(v.tone)))),
      h('p',{},v.reason));
  }
  function issue(e) {
    const check=checks.get(e.id);
    const label=e.type==='assign' ? t("派发任务") :
      e.type==='send' && e.state==='SENT' ? deliveryLabel(e) : factLabel(e);
    return h('div',{class:'th-issue'},
      h('button',{class:'th-moment',type:'button',onclick:go(e),title:stamp(e.at)+' · '+factLabel(e)},
        eventTime(h,e),h('span',{},label)),
      h('details',{},h('summary',{},h('span',{},check.reason)),
        h('div',{class:'th-expected'},h('b',{},t("当时应如何做")),check.expected),
        sources(check,factLabel(e))));
  }

  // One mark per assessed decision, in the same order as previous/next in
  // the event cards. The command group has a single keyboard tab stop.
  function decisions() {
    if (!actions.length) return;
    const rail=h('div',{class:'th-rail',role:'toolbar','aria-label':t("按时间定位决策")});
    const marks=actions.map((e,i)=>{
      const check=checks.get(e.id);
      const text=stamp(e.at)+' · '+factLabel(e)+' · '+verdicts[check.verdict]+' · '+check.reason;
      return h('button',{type:'button',class:check.verdict,title:text,'aria-label':text,
        tabindex:i?-1:0,onclick:go(e),'data-target':e.id});
    });
    rail.append(...marks);
    rail.onkeydown=event=>{
      const i=marks.indexOf(event.target);
      if (i<0) return;
      const next={ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:marks.length-1}[event.key];
      if (next===undefined) return;
      event.preventDefault();
      marks[i].tabIndex=-1;
      const mark=marks[(next+marks.length)%marks.length];
      mark.tabIndex=0;
      mark.focus();
    };
    return h('div',{class:'th-decisions'},t("{0} 次决策",actions.length),rail);
  }

  const topic=problems?t("发现的问题"):missing?t("仍需核实"):t("审查结论");
  const issueText=summary.first?.text ?? (risks.length ? null :
    summary.status==='unmet' ? t("交付未满足最后的要求。") :
    omitted.length ? null : missing ? t("现有证据不足以判断所有决定是否合理。") :
    actions.length ? t("在可核实的操作中，未发现明显问题。") : t("没有可单独判断的操作。"));
  const notes=['repair','cost','missing'].map(field=>statement(field,labels[field],summary[field])).filter(Boolean);
  return h('section',{class:'th-findings',tabindex:'-1','aria-label':t("分析结论")},
    h('div',{class:'th-overview'},
      statement('outcome',t("完成情况"),summary.outcome),
      h('section',{class:'th-feedback'},
        heading('feedback',t("用户反馈"),(!voices.length || summary.feedback?.length>0) &&
          h('span',{class:'th-signal '+tone},feedbackSummary(summary.feedback))),
        voices.slice(0,2).map(voice),
        voices.length>2 && h('details',{},h('summary',{},t("其他反馈（{0}）",voices.length-2)),voices.slice(2).map(voice)),
        !voices.length && h('p',{},summary.feedback ? t("没有找到用户明确评价处理结果的原话。") : t("这份记录未评估用户反馈。")))),
    h('div',{class:'th-result'},
      h('section',{class:'th-audit'+(problems?' has-issue':'')},
        h('div',{class:'th-audit-head'},heading(problems?'risk':missing?'missing':'check',topic,
          risks.length>0 && h('span',{class:'th-count'},risks.length)),decisions()),
        issueText && h('div',{class:'th-key'},h('p',{},issueText),sources(summary.first,topic)),
        omitted.length>0 && h('p',{class:'th-alert'},t("模型对「{0}」的分析未通过校验，已省略。",omitted.join('、'))),
        skipped>0 && h('p',{class:'th-alert'},t("受调用次数限制，{0} 个决定未单独审查。整段判断仍包含相关记录。",skipped)),
        risks.slice(0,4).map(issue),
        risks.length>4 && h('details',{class:'th-additional'},h('summary',{},t("更多问题（{0}）",risks.length-4)),risks.slice(4).map(issue)),
        uncertain.length>0 && h('details',{class:'th-uncertain'},
          h('summary',{},t("有 {0} 个决定缺少判断依据",uncertain.length)),uncertain.map(issue))),
      notes.length>0 && h('div',{class:'th-impact'},notes)));
}

export function drawTimeline({h,goal,sourceHref,evidenceHref,inspectDecision,messageLink,reveal,draft,messageSeq,focusId,originSeq,onPosition,agentName}) {
  const agentLabel=agentName();
  const checks=new Map((goal.checks ?? []).map(c=>[c.id,c]));
  const byId=new Map(goal.rows.map(e=>[e.id,e]));
  const receipts=callReceipts(goal.rows);
  const firstReceipt=new Map();
  const excerptFor=new Map(), repeated=new Set(), observed=new Set();
  const assigned=new Set();
  for (const e of goal.rows) {
    if (e.type==='reportSeen' && !firstReceipt.has(e.report)) firstReceipt.set(e.report,e);
    if (e.type==='assign' && !e.background) for (const s of e.seqs) assigned.add(s);
    if (e.type!=='input') continue;
    for (const seq of e.retained ?? []) {
      if (observed.has(seq)) repeated.add(e.id);
      observed.add(seq);
    }
    for (const m of e.excerpts) if (!excerptFor.has(m.seq)) excerptFor.set(m.seq,m.text);
  }
  const button=(text,onclick,cls='qa-reset')=>h('button',{type:'button',class:cls,onclick},text);
  const target=h('div',{class:'th-track'});
  const track=h('div',{class:'th-table-scroll',role:'region','aria-label':t("多人协作过程"),tabindex:'0'});
  const messages=goal.rows.filter(e=>e.type==='message');
  const byThread=new Set(messages.map(threadKey)).size>1;
  const multiplePeople=new Set(messages.map(m=>m.actor)).size>1;
  const multipleWorkers=new Set(goal.rows.filter(r=>workerEvents.has(r.type)&&r.task).map(r=>r.task)).size>1;
  const group=multiplePeople || multipleWorkers;
  const layout=formSelect({label:t("分列方式"),className:'select-sm',onchange:render,options:[
    group && ['role',t("按角色")],['person',t("按参与人")],byThread && ['room',t("按会话和话题")]].filter(Boolean)});
  const signals=new Map((goal.assessment?.feedback ?? []).map(f=>[f.id,f]));
  const elements=new Map();
  const sequence=new Map(goal.rows.map((e,i)=>[e.id,i]));
  let highlighted,highlightedSeq;
  const bg=h('input',{type:'checkbox',onchange:render});
  const more=h('input',{type:'checkbox',onchange:render});
  const taskLabel=e=>e.task && (e.round ? h('a',{class:'th-task',href:'#/task-history/task/'+e.task+'/'+e.round},
    e.task+' · '+t("第 {0} 轮",e.round)) : h('span',{},e.task));
  function highlight(id,seq) {
    const last=elements.get(highlighted);
    last?.classList.remove('th-focus');
    last?.querySelector('.th-origin[aria-current]')?.removeAttribute('aria-current');
    findings?.querySelector('.th-rail [aria-current]')?.removeAttribute('aria-current');
    if (id && verdictIndex.has(id)) findings?.querySelector('.th-rail')?.children[verdictIndex.get(id)]?.setAttribute('aria-current','true');
    highlighted=id;
    const node=elements.get(id);
    node?.classList.add('th-focus');
    const sources=id ? eventMessages(byId,byId.get(id)) : [];
    const message=sources.find(m=>m.seq===seq) ?? sources.find(m=>!m.background) ?? sources[0] ?? byId.get('M'+messageSeq) ?? byId.get('M'+goal.main[0]);
    highlightedSeq=message?.seq;
    const group=node?.querySelector('.th-origins');
    if (group && sources.length>1 && seq===highlightedSeq) {
      group.open=true;
      group.querySelector('[data-origin="'+seq+'"]')?.setAttribute('aria-current','true');
    }
    return message;
  }
  function mark(id,seq) {
    onPosition(id,highlight(id,seq));
  }
  // Scroll within the timeline. Preserve the exact row position when the
  // reader shows interleaved messages, expands details or switches lanes.
  function positionRow(node,previous) {
    const frame=track.getBoundingClientRect(), rect=node.getBoundingClientRect();
    if (previous) {
      if (previous.bottom<=frame.top || previous.top>=frame.bottom) return;
      track.scrollTop+=rect.top-previous.top;
    } else {
      const visible=Math.min(frame.height,window.innerHeight-frame.top-16);
      const height=visible>=160 ? visible : frame.height;
      if (rect.bottom>frame.top+height) track.scrollTop+=rect.top-frame.top-Math.max(60,(height-rect.height)/2);
    }
    if (rect.right>frame.right) track.scrollLeft+=rect.right-frame.right+12;
    if (rect.left<frame.left) track.scrollLeft+=rect.left-frame.left-12;
  }
  function jump(id,seq) {
    const r=byId.get(id);
    if (!r) return;
    reveal();
    if (!elements.has(id)) {
      if (r.background) bg.checked=true;
      if (r.details) more.checked=true;
      render();
    }
    mark(id,seq);
    const node=elements.get(id);
    if (node) {
      const details=node.querySelector('.th-verdict');
      if (details) details.open=true;
      node.scrollIntoView({block:'center',inline:'center'});
      node.focus({preventScroll:true});
    }
  }
  const refs=ids=>ids.filter(id=>byId.has(id)).map(id=>{
    const r=byId.get(id);
    return button(r.type==='message'?'#'+r.seq:stamp(r.at).slice(-8)+' '+factLabel(r),()=>jump(id),'th-ref');
  });
  function sourceLinks(event) {
    const messages=eventMessages(byId,event);
    return messages.map(message=>{
      const {seq}=message;
      const follow=click=>{
        if (click.button!==0 || click.ctrlKey || click.metaKey || click.shiftKey || click.altKey) return;
        click.preventDefault();
        mark(event.id,seq);
        inspectDecision(seq,click.currentTarget);
      };
      return h('span',{class:'qa-flex th-origin','data-origin':seq},
        event!==message && refs([message.id]),
        message.source && h('a',{href:sourceHref(message,event.id),onclick:()=>mark(event.id,seq)},t("原会话")),
        h('a',{href:evidenceHref(message,event.id),onclick:follow},t("决策依据")),
        messageLink?.(message));
    });
  }
  function eventRecords(e) {
    const links=sourceLinks(e);
    const call=e.decisionActivity && byId.get('A'+e.decisionActivity);
    const query=e.type==='reportSeen' && e.call && t("查询调用 #{0}",e.call);
    const group=links.length>1;
    return h('details',{class:group?'th-record th-origins':'th-record'},
      h('summary',{title:group?t("涉及 {0} 条消息",links.length):t("查看关联记录")},t("记录")),
      h('div',{class:'qa-flex th-from'},links,
        e.outbox && h('span',{},t("发送记录 #{0}",e.outbox)),
        e.inputs ? e.inputs.map(i=>h('span',{title:stamp(i.at)},t("任务输入 #{0}",i.id)+' ← #'+i.seq))
          : e.input && h('span',{},t("任务输入 #{0}",e.input)),
        call && button(t("查看决定时的调用 #{0}",call.activity),()=>jump(call.id),'th-ref'),
        query && (byId.has('A'+e.call) ? button(query,()=>jump('A'+e.call),'th-ref') : h('span',{},query)),
        e.report && h('span',{},t("报告 #{0}",e.report)),
        e.activity && (e.traceInput ? h('a',{href:'#/activity?input='+e.traceInput},t("活动 #{0}",e.activity))
          : h('span',{},t("活动 #{0}",e.activity))),
        e.tool && toolLabel(e)!==e.tool && h('code',{},e.tool)),
      e.type==='input' && e.direct?.map(m=>h('div',{class:'th-retained'},h('b',{},t("记录的输入"),' · #'+m.seq),
        m.quote && h('div',{class:'muted'},t("引用"),' · ',m.quote),m.text)));
  }
  function receiptLink(e) {
    if (e.type==='reportSeen') return button(t("报告 #{0}",e.report),()=>jump('R'+e.report),'qa-reset th-receipt');
    if (e.type==='report') {
      const received=firstReceipt.get(e.report);
      return received ? button(factLabel(received)+' · '+stamp(received.at).slice(-8),()=>jump(received.id),'qa-reset th-receipt')
        : h('span',{class:'th-detail'},t("无法确认 Router 是否收到"));
    }
    const receipt=e.type==='tool' && receipts.get(e.activity);
    if (!receipt || e.seqs.length!==1 || !receipt.seqs.includes(e.seqs[0])) return;
    const label=receipt.type==='assign' ? t("查看派发 {0}",receipt.task) :
      receipt.type==='send' && receipt.target ? t("查看回复 #{0}",receipt.target) : null;
    return label && button(label,()=>jump(receipt.id,e.seqs[0]),'qa-reset th-receipt');
  }
  const label=e=>e.type==='message' ? (e.sender || actorName(e.actor))+' · #'+e.seq : factLabel(e);
  const go=e=>()=>jump(e.id);

  function sources(part,topic) {
    const entries=[...new Set(part?.evidence)].map(id=>byId.get(id)).filter(Boolean);
    if (!entries.length) return;
    return h('details',{class:'th-sources'},
      h('summary',{'aria-label':t("{0}的依据，共 {1} 条",topic,entries.length)},t("{0} 条依据",entries.length)),
      h('div',{class:'th-citations'},entries.map(e=>
        h('button',{type:'button',class:'th-citation',onclick:go(e)},
          eventTime(h,e),h('b',{},label(e)),h('span',{},(e.text||e.title||e.task||'').slice(0,126))))));
  }
  const summary=goal.assessment;
  const actions=goal.rows.filter(r=>checks.has(r.id));
  const verdictIndex=new Map(actions.map((r,i)=>[r.id,i]));
  const verdicts={risk:t("可能有问题"),insufficient:t("证据不足"),reasonable:t("当时合理")};
  const findings=summary && drawFindings({h,summary,actions,checks,byId,go,verdicts,sources});
  const gaps=[...new Map([...goal.gaps,...(goal.needs??[])].map(g=>[g.id+'/'+g.need,g])).values()];
  const gapLabel=gap=>gap.need==='input' && goal.rows.some(e=>e.type==='input' &&
    e.clipped && e.seqs.includes(byId.get(gap.id)?.seq)) ?
    t("输入记录不完整，无法核实 Router 读到的全部内容") : gapText(gap.need);
  if (gaps.length) target.append(h('details',{class:'th-gaps'},
    h('summary',{},gaps.length===1 ? gapLabel(gaps[0]) : t("有 {0} 处记录需要核对",gaps.length)),
    gaps.map(g=>h('div',{},refs([g.id]),' ',gapLabel(g)))));
  function checkView(e,check) {
    const index=verdictIndex.get(e.id);
    const previous=actions[index-1],next=actions[index+1];
    return h('details',{class:'th-verdict '+check.verdict,open:check.verdict==='risk'},
      h('summary',{},verdicts[check.verdict]),h('p',{},check.reason),
      h('div',{},t("当时应如何做"),' · ',check.expected),
      sources(check,factLabel(e)),
      h('div',{class:'qa-flex th-check-nav'},h('span',{},(index+1)+' / '+actions.length),
        previous && button(t("上一项"),()=>jump(previous.id)),
        next && button(t("下一项"),()=>jump(next.id)),
        button(t("回到审查结论"),()=>{
          findings?.scrollIntoView({block:'start'});
          findings?.focus({preventScroll:true});
        })));
  }
  function row(e) {
    const isMessage=e.type==='message';
    const check=checks.get(e.id);
    const content=e.text || e.title;
    const text=content && (content.length>160 ?
      h('details',{class:'th-long'},h('summary',{},h('span',{},content.slice(0,125)+'… '),
        h('b',{},t("展开全文")),h('b',{},t("收起全文"))),h('div',{},content)) : h('div',{class:'th-short'},content));
    const signal=signals.get(e.id);
    const excerpt=isMessage && !observed.has(e.seq) && excerptFor.get(e.seq);
    const tone=stateTone(e);
    const info=eventSummary(e,byId);
    const receipt=receiptLink(e);
    const card=h('article',{class:'th-event '+tone,tabindex:'-1','data-event':e.id,'data-kind':e.type},
      h('div',{class:'th-core'},
        h('div',{class:'th-clock'},eventTime(h,e),
          isMessage && h('span',{class:layout.value==='person'?'th-actor':'th-card-identity'},(e.sender || actorName(e.actor))),
          isMessage && (layout.value==='person' || byThread) && h('span',{class:layout.value==='room'?'th-actor':'th-chat'},threadLabel(e)),
          !isMessage && h('span',{class:'th-actor'},workerEvents.has(e.type) && e.task ? 'Worker' : agentLabel),
          signal && h('span',{class:'th-signal '+signal.tone},feedbackLabel(signal.tone)),
          !isMessage && eventRecords(e)),
        h('div',{class:'qa-flex th-meta'},
          h('div',{class:'qa-flex th-facts'},
            h('b',{},info.title),
            info.status && h('span',{class:'th-tag '+(info.tone||'')},info.status),
            taskLabel(e),
            e.clipped && h('span',{class:'th-tag warn'},t("输入记录有截断")),
            receipt || (info.detail && h('span',{class:'th-detail'},isMessage ? '#'+e.seq : info.detail)),
            e.background && !isMessage && h('span',{},t("背景")),
            e.card && !e.body && h('span',{class:'th-tag warn'},t("卡片只有标题")),
            e.filtered && h('span',{class:'th-tag warn'},t("渠道已过滤")),
            isMessage && !e.background && assigned.size>0 && !assigned.has(e.seq) && h('span',{class:'th-tag warn'},t("未找到单独派发记录")))),
        e.change && h('strong',{class:'th-change'},e.change.change),text,
        excerpt && h('details',{class:'th-visible'},h('summary',{},t("Router 在上下文中读到的片段")),excerpt),
        isMessage && h('div',{class:'qa-flex th-row-tools'},sourceLinks(e)),
        check && checkView(e,check)));
    card.style.order=sequence.get(e.id);
    elements.set(e.id,card);
    return card;
  }
  const focus=goal.rows.filter(r=>r.type==='message' && !r.background);
  const peers=goal.rows.filter(r=>r.association==='worker');
  const response=draft && latestResponse(goal.rows);
  const relevantPeer=e=>peers.length<=3 || focus.some(m=>m.at<e.at);
  function visibleInPreview(e) {
    if (e.association==='related') return true;
    if (e.type==='send') return focus.some(m=>e.id===m.previous && e.card || m.quotes.includes(e.id));
    if (e.type!=='message') return false;
    if (e.via==='related' || e===response || ['later','shared','reply'].includes(e.association)) return true;
    if (e.association==='worker') return relevantPeer(e);
    return e.association==='quote' && focus.some(m=>m.quotes.length && m.refs.includes(e.seq));
  }
  function render() {
    const previous=elements.get(highlighted)?.getBoundingClientRect();
    elements.clear();
    const shown=goal.rows.filter(e=>(!e.background || bg.checked || draft && visibleInPreview(e)) &&
      (!e.details || more.checked || repeated.has(e.id)));
    const {lanes,bands}=processLanes(shown,layout.value,agentLabel);
    const header=lane=>h('th',{scope:'col',class:'th-column '+lane.kind,'data-lane':lane.id},
      h('span',{class:'th-lane-dot','aria-hidden':'true'}),h('span',{},lane.label));
    const body=bands.map((band,i)=>{
      const firstDay=band.day!==bands[i-1]?.day;
      const next=bands[i+1];
      // Compress long pauses without losing the order of distinct seconds.
      const seconds=next?.day===band.day ? next.second-band.second : 0;
      const step=40+Math.min(64,Math.round(7*Math.log2(1+seconds)));
      return [
        firstDay && h('tr',{class:'th-day'},h('th',{colspan:lanes.length,scope:'rowgroup'},h('span',{},stamp(band.second*1000).slice(0,5)))),
        h('tr',{class:'th-band',style:'--step:'+step+'px'},band.cells.map(({lane,span,event})=>
          h('td',{'data-lane':lane.id,class:'th-column '+lane.kind,rowspan:span},event && row(event)))),
      ];
    });
    const table=h('table',{class:'th-lanes','aria-label':t("按参与方对照消息与操作")},
      h('thead',{},h('tr',{},lanes.map(header))),h('tbody',{},body));
    table.style.setProperty('--columns',lanes.length);
    track.replaceChildren(table);
    if (highlighted) {
      if (!elements.has(highlighted)) return mark(null);
      highlight(highlighted,highlightedSeq);
      positionRow(elements.get(highlighted),previous);
    }
  }
  const first=messages.find(m=>!m.background || draft && m.via==='related');
  const current=byId.get('M'+messageSeq);
  const controls=h('div',{class:'th-options'},
    current && first && current!==first && h('span',{class:'th-jumps'},
      button(draft?t("较早的原话 #{0}",first.seq):t("任务开头 #{0}",first.seq),()=>jump(first.id),'th-ref'),
      button(t("所选消息 #{0}",current.seq),()=>jump(current.id),'th-ref')),
    (byThread || group) && layout,goal.rows.some(e=>e.background) && h('label',{},bg,t("穿插对话")),
    goal.rows.some(e=>e.details) && h('label',{},more,t("执行细节")));
  target.append(track);
  render();
  if (byId.has(focusId)) {
    requestAnimationFrame(()=>{ if (target.isConnected) jump(focusId,originSeq); });
  } else if (current && elements.has(current.id)) {
    // Highlight the entry without moving the page away from the summary or
    // overriding an explicitly linked event on return from the evidence tab.
    onPosition(undefined,highlight(current.id,current.seq));
    requestAnimationFrame(()=>{
      const node=elements.get(current.id);
      if (!node?.isConnected || highlighted!==current.id || !track.clientHeight) return;
      if (draft && track.getBoundingClientRect().top>window.innerHeight-160) {
        track.closest('.th-sheet')?.scrollIntoView({block:'start'});
      }
      positionRow(node);
    });
  } else mark(null);
  return {element:target,findings,controls,jump};
}
