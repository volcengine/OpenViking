// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { isFeedback } from './quality-rules.js';

export const hasTrace = row => !!row.feedback || isFeedback(row.flags);
export function traceMatch(row,filter) {
  if (!filter) return true;
  if (!hasTrace(row)) return false;
  if (filter === 'all') return true;
  if (filter === 'pending') return !row.feedback;
  if (filter === 'prior') return row.feedback?.verdict === 'risk' && row.review.verdict === 'clear';
  if (filter === 'traced') return !!row.feedback;
  return row.feedback?.verdict === filter || row.feedback?.kind === filter;
}

export function traceLabels() {
  return {
    all:t("用户反馈和之前的回复"),pending:t("还没检查之前的回复"),traced:t("已检查之前的回复"),
    prior:t("之前可能有问题，这次未见问题"),risk:t("之前的处理可能有问题"),
    clear:t("之前的处理未见问题"),unrelated:t("与之前的处理无关"),insufficient:t("之前的记录不足以判断"),
    complaint:t("表达不满"),correction:t("指出偏差"),chase:t("催问进度"),takeover:t("停止或接管"),
    confusion:t("理解困难"),other:t("其他表达"),unclear:t("不清楚用户在说哪件事"),
  };
}

export function traceView({h,row,eventName,copy,time,decisionLink,assessmentParts,locate}) {
  if (!hasTrace(row)) return null;
  const labels = traceLabels();
  const {feedback,context} = row;
  const sources = context?.requests ?? [];
  const picked = feedback?.request;
  const request = sources.find(r=>r.id===picked);
  function cite(id) {
    const action = request?.actions.find(a=>a.id===id);
    if (!request || (id !== picked && !action)) return id;
    const label = id === picked ? t("请求 #{0}",context.links[picked]) :
      action.type === 'send' && action.state === 'SENT' ? t("助手此前的回复") : eventName(action);
    return h('button',{type:'button',class:'life-link life-inline-cite',title:t("定位到证据 {0}",id),
      onclick:()=>locate(id,panel)},label);
  }
  function beforeFeedback(seconds) {
    if (seconds < 60) return t("反馈前 {0} 秒",seconds);
    if (seconds < 3600) return t("反馈前约 {0} 分钟",Math.round(seconds/60));
    return time(row.received-seconds*1000,{date:true});
  }
  const issues = {understanding:t("需求理解"),routing:t("任务派发"),execution:t("任务执行"),
    tools:t("工具使用"),memory:t("记忆使用"),delivery:t("发送与送达"),reply:t("回答质量"),other:t("其他风险")};
  const relations = {root:t("话题起点"),quoted:t("引用的回复"),parent:t("用户回复的消息"),recent:t("同一用户此前的消息")};
  const renderRequest = r => {
    const seq = context.links[r.id];
    const highlight = picked === r.id;
    return h('details',{class:'life-request'+(highlight ? ' selected':''),open:highlight || !feedback && r===sources[0]},
      h('summary',{'data-event':r.id},h('b',{},'#'+seq),' · ',h('span',{},relations[r.relation]),' · ',r.text),
      h('div',{class:'life-flex'},h('a',{class:'life-link',href:decisionLink(seq)},t("查看原请求的任务历程 ›")),
        !r.sameUser && h('span',{class:'muted'},t("无法确认为同一发送者")),
        r.incomplete && h('span',{class:'muted'},t("部分事件已截取"))),
      r.actions.length ? r.actions.map(a=>{
        const cited = highlight && feedback.evidence.includes(a.id);
        return h('div',{class:'life-earlier'+(cited ? ' cited':''),tabindex:-1,'data-event':a.id},
          h('div',{class:'life-flex'},h('b',{title:a.state},eventName(a)),
            a.task && h('a',{class:'life-link',href:'#/task-history/task/'+encodeURIComponent(a.task)+'/'+a.round},
              a.task+' · '+t("第 {0} 轮",a.round)),
            h('span',{class:'muted'},beforeFeedback(-a.seconds)),
            a.quoted && h('span',{class:'chip'},t("被引用的回复")),
            cited && h('span',{class:'qa-trace-tag'},t("模型依据"))),
          a.text && h('div',{class:'life-text'},a.text));
      }) : h('div',{class:'muted'},t("用户反馈前，没有找到助手对这条请求的回复或操作。")));
  };
  const panel = h('section',{class:'life-trace'},
    h('div',{class:'life-flex'},h('h3',{},t("用户在说之前哪次处理？")),
      h('span',{class:'muted'},t("只看用户反馈前的记录"))),
    feedback ? h('div',{class:'life-attribution '+feedback.verdict},
      h('div',{class:'life-flex'},h('b',{},labels[feedback.kind]),' · ',h('strong',{},labels[feedback.verdict]),
        issues[feedback.issue] && h('span',{},issues[feedback.issue]),
        picked && h('a',{class:'life-link',href:decisionLink(context.links[picked])},'#'+context.links[picked]),
        h('span',{class:'muted'},t("模型推断，需核实"))),
      h('div',{},assessmentParts(feedback,cite))) :
      h('p',{class:'muted'},t("还没检查之前的回复。下面是可能相关的对话，时间相近的消息也可能在说别的事。")),
    sources.length ? [...sources].sort((a,b)=>Number(b.id===picked)-Number(a.id===picked)).map(renderRequest)
      : h('p',{class:'muted'},t("没找到明确相关的请求。可回到原会话查看。")),
    h('div',{class:'life-flex life-bound'},h('b',{},t("收到反馈")),' · ',time(row.received,{date:true}),' · ',
      t("这次处理"),' · ',copy.verdict[row.review.verdict]));
  return panel;
}
