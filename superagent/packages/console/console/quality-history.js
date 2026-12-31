// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { memoryEvidence } from './router-input.js';
import { t } from './i18n.js';
import { historyHref, rangeFields, localDay, workerSelection } from './quality-range.js';
import { isFeedback, isPriority } from './quality-rules.js';
import { arkSession, modelSettings } from './quality-settings.js';
import { formSelect } from './select.js';
import { contextGroups, contextSource, journeyTrack } from './quality-context.js';
import { actorName, assessmentStatus, conversationLabel, factLabel, latestResponse, recordedProgress, stamp } from './quality-history-timeline.js';

const busy=job=>job && ['running','stopping'].includes(job.state);
const n=value=>value.toLocaleString();
const ids=seqs=>seqs.map(s=>'#'+s).join(' · ');
const charge=()=>t("方舟会分析对话原文、执行记录及所选消息附带的偏好和召回正文，可能产生费用。");
function errorText(code,problem) {
  if (code==='invalid_assessment') return ({
    incomplete:t("模型没有返回完整结果"),json:t("模型返回的内容无法解析为 JSON"),
    format:t("模型返回的字段格式不符"),text:t("模型遗漏了必填文字或内容过长"),
    enum:t("模型返回了不支持的选项"),seeds:t("模型没有识别所选消息对应的任务"),
    citations:t("模型未按要求列出引用编号"),evidence:t("模型引用了本次材料中没有的记录"),
    action:t("模型没有引用当前动作"),input:t("模型没有引用当前动作对应的消息"),
  })[problem] ?? t("模型回答的格式或引用有误");
  return ({history_scope:t("这段时间里没有找到可分析的消息，请检查日期和消息序号。"),
    invalid_analysis:t("任务历程请求无效，请刷新页面后重新打开一条消息。"),
    history_unavailable:t("当前实例缺少区分会话和话题所需的记录。"),
    history_budget:t("本次分析达到调用上限，请缩短日期范围再试。"),
    history_too_large:t("相关记录过多，请缩短日期范围再试。"),
    history_storage:t("本地分析目录不可用。"),history_failed:t("未能完成审查，请检查网络、模型和本地保存目录。"),
    study_changed:t("分析方式已变化，以下为之前保存的结果。"),
    invalid_study:t("已有分析文件无法读取或版本不匹配，请先备份并检查文件。"),
    analysis_not_found:t("找不到这份任务历程。"),analysis_busy:t("当前数据正在预览或分析，请稍后刷新。"),
    analysis_key_required:t("请填写方舟 API Key。"),invalid_configuration:t("请填写 ep- 开头的火山方舟接入点 ID。"),
    preview_expired:t("分析材料已过期，请重新打开这条消息。"),
    http_400:t("模型请求参数无效"),http_401:t("模型密钥无效"),http_403:t("没有模型访问权限"),
    http_404:t("模型不可用"),http_429:t("模型请求受限，请稍后再试"),
    timeout:t("方舟请求超时，请稍后重试。"),forbidden:t("仅本机直连的控制台可发起分析。"),
  })[code] ?? t("操作未完成，请检查连接并重试。");
}

export function historySamples(data) {
  const available = r => ['group','p2p'].includes(r.chatType);
  const rank=r=>r.flags.redispatch ? 0 : isFeedback(r.flags)?1:isPriority(r.flags)?2:3;
  const matches=data.rows.filter(r=>!r.controlFor && available(r))
    .sort((a,b)=>rank(a)-rank(b)||b.received-a.received);
  const audit=[...(data.audit??[]),...data.rows.filter(r=>r.controlFor)].filter(available);
  return {matches,audit};
}

// One saved review may contain several goals. Match follow-ups in the
// individual goal too, but never a neighbouring background message.
export function matchingGoal(item,term) {
  if (!term) return 0;
  const number=Number(term.replace(/^#/,''));
  const exact=item.goals.findIndex(g=>g.main.includes(number));
  if (exact!==-1) return exact;
  const index=item.goals.findIndex(g=>g.name.toLowerCase().includes(term) || ids(g.main).includes(term));
  return index<0 && ids(item.seqs).includes(term) ? 0 : index;
}

// Use exact membership only. A neighbouring message, a title match or a
// rule flag cannot transfer a stored conclusion to another task.
export function savedForMessage(items,seq) {
  for (const item of items) {
    const index=item.goals.findIndex(goal=>goal.main.includes(seq));
    if (index!==-1) return {item,index};
    if (item.seqs.length===1 && item.seqs[0]===seq && !item.goals.length) return {item,index:0};
  }
}

export function messageNumber(value) {
  const text=String(value??'').trim().replace(/^#/,'');
  return /^[1-9]\d{0,15}$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}

// A saved task can match today's list because of an amendment, even when
// the original request predates the filter. Keep that message reachable.
export function originalDates(study,window,at) {
  if (study && (at<window.start || at>=window.end)) return {start:study.start,end:study.end};
}

export function historyView({h,initial,range,time,query,names,client,isCurrent,reviewSelectionHref,
  renderEvidence,loadSamples,onAnchor,actions,embedded=false,onUrlChange=null,onNavigate=null,
  onStudyChanged=null,onCleanup=null,agentName}) {
  const root=h('div',{class:'th-root'});
  const live=()=>root.isConnected && isCurrent();
  const call=(action,props={})=>client({action,...props});
  const button=(text,onclick,cls='qa-reset')=>h('button',{class:cls,type:'button',onclick},text);
  const url=params=>historyHref(range,params);
  const aside=h('div',{class:'th-list'});
  const detail=h('div',{class:'th-main'});
  const status=h('div',{class:'th-status','aria-live':'polite'});
  const dialog=h('dialog',{class:'panel qa-run qa-dialog th-dialog','aria-labelledby':'th-title'});
  // Suggestions are navigation only. A direct message or saved goal can
  // open without waiting for the rule scan (or if the scan is unavailable).
  let triggers={matches:[],audit:[]},loadingSamples=true,failedSamples=false,readingSamples=false;
  let items=initial.items,job,modalId=0,selection=0,active=null,run=null,tab='matches',timer;
  let reading,updateForm,currentTimeline,submitted,updateStart;
  const onError=e=>h('div',{role:'alert',class:'qa-run-error'},errorText(e.code));
  const body=h('section',{class:'th-slot'});
  const back=h('button',{type:'button',class:'qa-reset',onclick:()=>dialog.close()},t("关闭"));
  function modal(title,...nodes) {
    modalId++;
    updateForm=null;
    body.replaceChildren(...nodes);
    dialog.replaceChildren(h('div',{class:'panel-head'},h('h2',{id:'th-title'},title),back),body);
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop=0;
    return modalId;
  }
  dialog.addEventListener('close',()=>{
    if (dialog.open) return;
    modalId++;updateForm=null;body.replaceChildren();
  });
  function current(id) { return id===modalId && dialog.open && live(); }
  function saveUrl(params) {
    const href=url(params);
    if (embedded) onUrlChange?.(href);
    else history.replaceState(history.state,'',href);
  }
  function navigate(href) {
    if (embedded && onNavigate) onNavigate(href);
    else location.hash=href;
  }
  onCleanup?.(()=>{ clearTimeout(timer); });
  function showTitle(text) { detail.replaceChildren(h('div',{class:'panel th-blank',role:'status'},text)); }
  function showSheet(...content) {
    detail.replaceChildren(h('article',{class:'panel th-sheet'},...content));
    if (embedded) {
      root.closest?.('.th-drawer-body')?.scrollTo?.({top:0});
      return;
    }
    const top=detail.getBoundingClientRect().top;
    if (top<0 || top>window.innerHeight-100) detail.scrollIntoView({block:'start'});
  }

  function candidates(data) {
    const groups=contextGroups(data.messages);
    const names=new Map(groups.map(g=>[g.key,g.label]));
    const group=formSelect({label:t("消息来源"),className:'select-sm',onchange:()=>{limit=30;draw();},options:[
      ['all',t("全部消息")+' · '+n(data.messages.length)],
      ...groups.map(g=>[g.key,g.label+' · '+n(g.count)])]});
    const rank=m=>m.seed?0:m.via==='related'?1:2;
    const ordered=[...data.messages].sort((a,b)=>rank(a)-rank(b));
    const list=h('div',{class:'th-records'}), filter=h('input',{type:'search',placeholder:t("查找消息或序号"),'aria-label':t("查找消息或序号")});
    let limit=30;
    function draw() {
      const term=filter.value.toLowerCase().trim();
      const shown=ordered.filter(m=>(group.value==='all'||contextSource(m)===group.value)
        && (!term || ['#'+m.seq,m.text,m.source?.name].join(' ').toLowerCase().includes(term)));
      list.replaceChildren(...shown.slice(0,limit).map(m=>{
        const details=h('details',{},h('summary',{},'#'+m.seq,' · ',stamp(m.at),' · ',m.sender || actorName(m.actor),' · ',
          names.get(contextSource(m)),' · ',conversationLabel(m.source,m.room)),
          h('div',{},m.text));
        details.ontoggle=async()=>{
          if (!details.open || details.dataset.loaded) return;
          details.dataset.loaded='true';
          const node=h('div',{class:'muted'},t("正在读取…"));
          details.append(node);
          try {
            const {events}=await call('inspect',{id:data.id,seq:m.seq});
            if (!details.isConnected) return;
            if (!events.length) { node.textContent=t("未找到关联操作。"); return; }
            node.replaceChildren(...events.map(e=>h('div',{},stamp(e.at),' · ',
              !e.seqs.includes(m.seq) && t("之前的回复")+' · ',factLabel(e),' ',e.task,e.text ? ' · '+e.text:'')));
          } catch(e) { node.replaceChildren(onError(e)); }
        };
        return h('div',{class:'th-candidate'},details,h('div',{class:'th-excerpt'},m.text));
      }));
      if (shown.length>limit) list.append(button(t("再看 30 条"),()=>{limit+=30;draw();}));
      if (!shown.length) list.append(h('div',{class:'empty'},t("没有符合筛选条件的消息")));
    }
    filter.oninput=()=>{limit=30;draw();};
    draw();
    return h('div',{class:'th-candidates'},h('div',{class:'th-candidate-filters'},group,filter),list);
  }

  function analysisMaterials(data) {
    const privateChat=data.groups.some(g=>g.chatType==='p2p');
    return h('details',{class:'th-materials'},
      h('summary',{},t("查看分析材料")),
      h('p',{},privateChat?t("只检查这段私聊及其关联的操作。"):t("会结合原话、相关对话和实际执行记录核实任务。")),
      data.estimate.chunks>1 && data.messages.some(m=>m.via==='related') &&
        h('p',{},t("对话分为 {0} 段。每段都带上所选消息和可能相关的原话，由模型判断哪些属于同一个目标。",n(data.estimate.chunks))),
      h('div',{class:'muted'},localDay(data.start),' – ',localDay(data.end-1),' · ',
        t("最多涉及 {0} 条消息、{1} 次模型调用。",n(data.messages.length),n(data.estimate.limit))),
      candidates(data));
  }

  function earlierNotice(data,params) {
    if (!(data.earlierAt>0 && data.earlierAt<data.start)) return null;
    const range={start:data.earlierAt,end:data.end};
    return h('div',{class:'th-alert'},t("有更早的关联记录，当前日期范围未包含这些原话。"),' ',
      h('a',{class:'qa-link',href:historyHref(range,{...params,preview:1})},t("从 {0} 开始查看",localDay(range.start))));
  }

  // Navigation never submits credentials. A configured tab needs just one
  // explicit click on the action for this message.
  function analysisControl(data) {
    const note=h('div',{class:'qa-run-error',role:'alert'});
    const session=arkSession();
    const buttonText=data.resume?t("继续分析"):savedForMessage(items,data.seqs[0])?t("重新分析"):t("分析任务");
    const start=button(buttonText,()=>begin(),'btn primary small th-analyze');
    const revision=selection;
    let posting=false,used=false;
    const here=()=>live() && revision===selection;
    const sync=()=>{ start.disabled=posting || busy(job); };
    if (!data.resume) updateStart=sync;
    sync();
    function configure() {
      const config=modelSettings({h,onchange:check});
      const issue=h('div',{class:'qa-run-error',role:'alert'});
      const launch=button(buttonText,()=>begin(config),'btn primary');
      function check() {
        const mismatch=data.resume && data.resume.model!==config.read();
        issue.textContent=mismatch ? t("请使用原接入点 {0}。",data.resume.model) : '';
        launch.disabled=posting || busy(job) || !config.valid() || !config.hasKey() || !!mismatch;
      }
      check();
      modal(t("分析任务"),h('div',{class:'qa-run-body th-run'},
        h('strong',{},ids(data.seqs),' · ',data.groups.map(g=>conversationLabel(g,g.room)).join(' · ')),
        data.resume && h('p',{},t("复用已完成的 {0} 步，从上次中断处继续。",data.resume.steps)),
        analysisMaterials(data),config.panel,issue,h('div',{class:'qa-run-confirm'},h('span',{class:'muted'},charge()),launch)));
      updateForm=check;
    }
    async function begin(config) {
      if (!here() || posting || busy(job)) return;
      if (used || !config && !data.resume && data.expiresAt<=Date.now()) {
        return select(data.seqs[0],{fresh:true,analyze:true});
      }
      const ep=config ? config.read() : session.ep.read();
      const key=config ? config.confirmedKey() : session.key.read();
      if (!ep || !key || data.resume && data.resume.model!==ep) return configure();
      posting=true;
      sync();updateForm?.();
      const token=modalId;
      try {
        const response=await call('start',{id:data.id,ep,key,confirm:true});
        if (!live()) return;
        used=true;
        submitted={revision,id:response.job.id};
        if (config && current(token)) dialog.close();
        showJob(response.job);
      } catch(e) {
        if (!here()) return;
        if (config && current(token)) dialog.close();
        used=e.code==='preview_expired';
        note.replaceChildren(onError(e));
        if (data.resume) status.append(note);
      } finally {
        posting=false;
        if (here()) { sync();updateForm?.(); }
      }
    }
    return {element:h('div',{class:'th-primary'},start,h('small',{},charge()),note),begin,configure};
  }
  function showJob(next) {
    clearTimeout(timer);
    job=next;
    updateStart?.();
    updateForm?.();
    status.replaceChildren();
    if (!job) return;
    const {state,id}=job;
    const activeJob=busy(job);
    const stage={group:t("整理用户目标"),check:t("核对执行记录"),decision:t("逐项审查决定"),outcome:t("检查交付")}[job.stage] ??
      t("整理用户目标");
    const progress=stage+(job.total?' '+job.step+' / '+job.total:'');
    const taskMessage=state==='stopping'?t("正在停止…"):activeJob?progress:
      state==='failed'?(job.stage?progress+' · ':'')+errorText(job.error,job.problem):state==='stopped'?t("本次已停止"):
      t("分析完成");
    const text=[taskMessage,job.reused && t("已复用 {0} 步",job.reused),t("已调用 {0} 次",job.calls),n(job.tokens)+' Token'].filter(Boolean).join(' · ');
    const resume=job.retry?.expiresAt>Date.now() && button(t("继续分析"),async()=>{
      resume.disabled=true;
      try {
        const preview=await call('resume',{id:next.retry.id});
        if (live() && resume.isConnected && !dialog.open) analysisControl(preview).configure();
      } catch(e) {
        if (live() && resume.isConnected) status.append(onError(e));
        if (e.code==='preview_expired') resume.remove();
      } finally { resume.disabled=false; }
    });
    const stop=()=>button(t("停止分析"),async()=>{
      try { const r=await call('cancel',{id}); if (live()) showJob(r.job); }
      catch(e) { status.append(onError(e)); }
    });
    if (activeJob || job.saved && run!==job.saved || state==='failed' || state==='stopped') {
      status.append(h('div',{class:'panel th-job'},h('span',{},ids(job.seqs),'　',text),
        activeJob && stop(),resume,resume && h('span',{class:'muted'},t("可复用 {0} 步，保留至 {1}",job.retry.steps,stamp(job.retry.expiresAt).slice(-8))),
        job.saved && button(t("查看分析结果"),()=>openStudy(job.saved)),
        !activeJob && button(t("收起"),()=>status.replaceChildren())));
    }
    if (activeJob) timer=setTimeout(async()=>{
      if (!live()||job?.id!==id) return;
      try {
        const r=await call('status');
        if (!live() || job?.id!==id) return;
        showJob(r.job);
        if (r.job?.saved) {
          await loadList();
          if (live() && !dialog.open && submitted?.id===r.job.saved && submitted.revision===selection) {
            void openStudy(r.job.saved);
          }
        }
      } catch(e) { if(live())status.append(onError(e),button(t("重试"),()=>showJob(next))); }
    },1300);
  }

  let page=0;
  const search=h('input',{type:'search',placeholder:t("查找消息或序号"),'aria-label':t("查找消息或序号")});
  const list=h('div',{class:'th-entries'}),pager=h('div',{class:'qa-pager'}),filters=h('div',{class:'seg-pill'});
  const tabs=[['matches',t("规则命中")],['audit',t("未命中抽查")],['saved',t("已分析")]];
  const direct=h('button',{type:'submit',class:'btn small'},t("打开消息"));
  const find=h('form',{class:'th-search',onsubmit:e=>{
    e.preventDefault();
    const seq=messageNumber(search.value);
    if (seq) {
      dialog.close();
      if (savedForMessage(items,seq) || triggers[tab]?.some(row=>row.seq===seq)) void select(seq);
      else navigate('#/task-history/seq/'+seq);
    }
  }},search,direct);
  aside.append(h('div',{class:'th-filter'},filters,find),list,pager);
  function directory(which) {
    tab=which;
    search.value='';
    page=0;
    drawList();
    modal(t("选择消息或任务"),aside);
    search.focus();
    if (tab!=='saved') void samples();
  }
  const pick=button(t("查找消息"),()=>directory('matches'),'btn small');
  const saved=button(t("分析记录"),()=>directory('saved'),'btn small');
  actions.append(pick,saved);
  async function samples() {
    if (!loadingSamples && !failedSamples || readingSamples) return;
    readingSamples=true;
    failedSamples=false;
    loadingSamples=true;
    try { triggers=historySamples(await loadSamples()); }
    catch { failedSamples=true; }
    finally { readingSamples=false;loadingSamples=false; }
    if (live()) drawList();
  }
  function startRow(r,saved,term) {
    const index=saved ? matchingGoal(r,term) : 0;
    const selected=saved ? r.id===run : active===r.seq;
    const goal=r.goals?.[index];
    const content=saved ? (term ? goal?.name : r.goals.map(g=>g.name).join(' · ')) || t("未识别到用户任务") : r.text;
    const goalStatus=goal && (term || r.goals.length===1) && assessmentStatus(goal.status);
    const label=saved ? [t("{0} 个用户目标",r.goals.length),goalStatus].filter(Boolean).join(' · ') :
      tab==='audit'?t("未命中规则"):Object.keys(r.flags).map(k=>names[k]).join(' · ');
    const open=()=>{
      dialog.close();
      if (saved) void openStudy(r.id,index,false,messageNumber(term));
      else void select(r.seq);
    };
    return h('div',{class:'th-entry'},
      h('button',{type:'button',class:'th-entry-button','aria-pressed':String(selected),onclick:open},
        h('div',{class:'qa-flex'},h('b',{},saved?ids(r.seqs):'#'+r.seq),h('time',{},time(saved?r.createdAt:r.received,{date:true}))),
        h('div',{class:'th-excerpt'},content),h('div',{class:'qa-flex'},h('span',{class:'muted'},label)),
        goal?.issue && h('div',{class:'th-list-issue'},goal.issue)));
  }
  function drawList() {
    direct.hidden=!messageNumber(search.value);
    filters.replaceChildren(...tabs.map(([id,name])=>button(name+' '+(id!=='saved' && loadingSamples?'…':n(id==='saved'?items.length:triggers[id].length)),()=>{
      tab=id;page=0;search.value='';drawList();list.scrollTop=0;if (tab!=='saved') void samples();
    },tab===id?'active':'')));
    const term=search.value.trim().toLowerCase();
    const saved=tab==='saved';
    search.placeholder=saved?t("查找目标或消息序号"):t("查找消息或序号");
    const rows=saved ? items.filter(r=>matchingGoal(r,term)>=0) : triggers[tab].filter(r=>!term ||
      [ids([r.seq]),r.text,r.name,...Object.keys(r.flags).map(k=>names[k])].join(' ').toLowerCase().includes(term));
    const pages=Math.max(1,Math.ceil(rows.length/24));
    page=Math.min(page,pages-1);
    list.replaceChildren(...rows.slice(page*24,page*24+24).map(r=>startRow(r,saved,term)));
    if (!rows.length) {
      const notice = saved ? t("还没有分析记录") : loadingSamples ? t("正在读取…") :
        failedSamples ? t("暂时无法加载筛查线索，仍可输入消息序号。") : t("没有符合筛选条件的消息");
      list.append(h('div',{class:'empty'},term ? t("没有符合筛选条件的消息") : notice));
    }
    const flip=i=>{page+=i;drawList();list.scrollTop=0;};
    const prev=button(t("上一页"),()=>flip(-1)),next=button(t("下一页"),()=>flip(1));
    prev.disabled=!page;next.disabled=page>=pages-1;
    pager.replaceChildren(prev,h('span',{},(page+1)+' / '+pages),next);
    pager.hidden=pages<=1;
  }
  search.oninput=()=>{page=0;drawList();list.scrollTop=0;};
  async function loadList() {
    const r=await call('list',rangeFields(range));
    if (!live()) return;
    items=r.items;
    drawList();
    onStudyChanged?.();
  }

  function reader(params, input, options) {
    if (!params.worker || String(input)!==params.seq) return renderEvidence(input,options);
    return renderEvidence(input,{...options,expectedSeq:input,
      identity:{kind:'task',value:params.worker,round:params.round ? Number(params.round) : undefined}});
  }
  function selectedMemory(rows,seq) {
    return memoryEvidence(h,rows.filter(e=>e.type==='input').flatMap(e=>
      (e.direct??[]).filter(m=>m.seq===seq).flatMap(m=>m.memory??[])));
  }

  function timeline(goal,params,restore,study) {
    const position=focus=>({...params,...focus});
    currentTimeline=journeyTrack({
      h,goal,query,draft:!params.run,restore,messageSeq:active,reviewSelectionHref,agentName,
      renderEvidence:(input,options)=>reader(params,input,options),
      messageLink:message=>message.seq!==active && h('a',{
        href:historyHref(originalDates(study,initial.window,message.at)??range,{seq:message.seq}),
      },t("任务历程")),
      href:focus=>url(position(focus)),
      onPosition:(focus,source)=>{
        saveUrl(position(focus));
        onAnchor(source);
      },
    });
    return currentTimeline.element;
  }

  function detailsFor(item,goal) {
    const link=seq=>button('#'+seq,()=>currentTimeline.jump('M'+seq),'th-ref');
    return h('details',{class:'th-analysis-meta'},
      h('summary',{},t("分析依据与用量")),
      goal && h('div',{class:'qa-flex'},t("关联消息"),goal.main.map(link)),
      h('div',{},localDay(item.start),' – ',localDay(item.end-1),' · ',stamp(item.createdAt)),
      h('div',{},[typeof item.source==='string' && item.source || item.model,
        t("已调用 {0} 次",item.calls),n(item.tokens)+' Token'].join(' · ')));
  }

  function recordedSummary(rows) {
    const reply=latestResponse(rows);
    const sent=rows.findLast(r=>!r.background && r.type==='send');
    const failure=rows.findLast(r=>!r.background && r.state==='FAILED');
    const jump=(text,row)=>button(text,()=>currentTimeline.jump(row.id),'th-ref');
    return h('div',{class:'th-preliminary'},
      h('span',{},h('b',{},t("完成情况")),recordedProgress(rows)),
      reply ? h('span',{},h('b',{},t("用户后续")),jump((reply.sender || actorName(reply.actor))+' · #'+reply.seq,reply),
        reply.text.slice(0,55)+(reply.text.length>55?'…':'')) :
        sent?.state==='SENT' && h('span',{},h('b',{},t("用户后续")),t("未见直接引用该回复的消息")),
      failure && h('span',{class:'th-local-failure'},h('b',{},t("执行异常")),
        jump(stamp(failure.at).slice(-8)+' · '+factLabel(failure),failure)));
  }

  async function select(seq,{restore=false,fresh=false,analyze=false}={}) {
    const revision=++selection;
    active=seq;run=null;updateStart=null;
    onAnchor('#/router-review');
    if (!seq) return showTitle(t("请输入有效的消息序号。"));
    const params={seq:String(seq),...(restore ? workerSelection(query) : {})};
    const prior=savedForMessage(items,seq);
    if (fresh && prior || restore && query.get('preview')==='1') params.preview=1;
    if (!params.preview && prior && !(restore && (params.worker || query.has('focus') || query.has('evidence')))) {
      return openStudy(prior.item.id,prior.index,false,seq);
    }
    if (!restore) saveUrl(params);
    drawList();
    showTitle(t("正在查找对话、派发和交付记录…"));
    try {
      if (reading) await reading.catch(()=>{});
      if (!live() || revision!==selection) return;
      const data=await (reading=call('prepare',{...rangeFields(range),seqs:[seq]}));
      if (!live() || revision!==selection) return;
      const lead=data.messages.find(m=>m.seq===seq);
      const control=analysisControl(data);
      const title=lead.text.split(/\n|\s+(?:#|>)\s+/)[0].replace(/^#+\s*/,'').trim() || lead.text;
      const meta=h('div',{class:'th-head'},
        h('div',{class:'th-summary'},
          h('div',{class:'th-lead'},
            h('div',{class:'th-byline'},'#'+seq,' · ',conversationLabel(lead.source,lead.room),' · ',stamp(lead.at),
              ' · ',t("记录截至 {0}",stamp(data.end-1))),
            h('h2',{},title.slice(0,90)+(title.length>90?'…':'')),
            recordedSummary(data.rows)),
          control.element),
        earlierNotice(data,params),selectedMemory(data.rows,seq),analysisMaterials(data));
      showSheet(meta,timeline(data,params,restore));
      if (analyze) void control.begin();
    } catch(e) {
      if (!live() || revision!==selection) return;
      const holder=h('div',{class:'th-fallback'});
      detail.replaceChildren(h('div',{class:'panel th-blank'},onError(e),
        e.code==='history_scope' && range!==30 && h('a',{class:'qa-link',href:historyHref(30,params)},t("在最近 30 天内查看")),
        button(t("重试"),()=>select(seq,{fresh:true}))),holder);
      holder.append(reader(params,seq,{alive:()=>live() && holder.isConnected}));
    } finally {
      if (revision===selection) reading=null;
    }
  }

  async function openStudy(id,goalIndex=0,restore=false,sourceSeq) {
    const revision=++selection;
    run=id;updateStart=null;
    onAnchor('#/router-review');
    showTitle(t("正在读取…"));
    try {
      const item=await call('open',{id});
      if (!live() || revision!==selection) return;
      if (job?.saved===id) status.replaceChildren();
      function show(i,restorePosition=false) {
        const goal=item.goals[i];
        active=goal?.main.includes(sourceSeq) ? sourceSeq : item.seqs.find(seq=>goal?.main.includes(seq)) ?? item.seqs[0];
        const params={run:id,goal:i||'',message:active};
        const at=goal?.rows.find(m=>m.id==='M'+active)?.at ?? item.anchors?.[item.seqs.indexOf(active)];
        const dates=originalDates(item,initial.window,at);
        const preview=historyHref(dates??range,{seq:active,preview:1});
        if (!goal) { saveUrl(params);onAnchor('#/router-review'); }
        const picker=formSelect({label:t("切换用户目标"),className:'select-sm',value:i,onchange:()=>show(picker.value),
          options:item.goals.map((g,pos)=>[pos,
            (pos+1)+' / '+item.goals.length+' · '+g.name+' · '+assessmentStatus(g.assessment.status)])});
        const remove=()=>modal(t("删除这份任务历程？"),h('div',{class:'qa-run-body'},
          h('p',{},t("只删除这次分析的结果。原消息和执行记录会保留。")),
          button(t("确认删除"),async()=>{
            try {
              await call('remove',{id,confirm:true});
              if (!live()) return;
              dialog.close();status.replaceChildren();run=null;onAnchor('#/router-review');
              await loadList();
              if (!live() || revision!==selection) return;
              if (dates) navigate(preview);
              else void select(active,{fresh:true});
            }catch(e){body.append(onError(e));}
          },'btn small')));
        const repeat=button(t("重新分析"),()=>select(active,{fresh:true,analyze:true}),'btn small');
        repeat.title=charge();
        updateStart=()=>{ repeat.disabled=!!busy(job); };
        updateStart();
        const top=h('div',{class:'th-head th-reviewed'},
          h('div',{class:'th-summary'},
            h('div',{class:'th-lead'},
              h('div',{class:'th-title-row'},
              h('h2',{},goal?.name??t("未识别到用户任务")),
              goal && h('strong',{class:'th-outcome-label '+goal.assessment.status},assessmentStatus(goal.assessment.status))),
            h('div',{class:'th-byline'},'#'+active,' · ',t("记录截至 {0}",stamp(item.end-1)),
              ' · ',t("分析于 {0}",stamp(item.createdAt)),
              typeof item.source==='string' && item.source && ' · '+item.source)),
          h('div',{class:'qa-flex th-review-actions'},
            h('a',{class:'qa-link',href:preview},dates ? t("按原分析日期准备对话") : t("重新准备对话")),
            !dates && repeat,button(t("删除"),remove,'btn small ghost th-remove'))),
          item.goals.length>1 && h('label',{class:'th-goal'},t("切换用户目标"),picker),
          !goal && h('p',{},t("根据当前对话无法确定用户要完成的事。请核对原话。")),
          earlierNotice(item,{seq:active}),goal && selectedMemory(goal.rows,active),
          !items.some(r=>r.id===item.id) && h('div',{class:'th-alert'},t("此任务不在当前筛选日期内，仍显示原审查结果。")),
          (!item.current || item.unresolved) && h('div',{class:'th-alert'},item.current?t("还有关联消息未核实，结论需复核。"):errorText('study_changed')));
        showSheet(top,goal && timeline(goal,params,restorePosition,item),detailsFor(item,goal));
        drawList();
      }
      show(item.goals[goalIndex]?goalIndex:0,restore && !!item.goals[goalIndex]);
    } catch(e) { if (live() && revision===selection) detail.replaceChildren(h('div',{class:'panel th-blank'},onError(e),
      button(t("重试"),()=>openStudy(id,goalIndex,restore,sourceSeq)),sourceSeq && button(t("查看消息"),()=>select(sourceSeq,{fresh:true})))); }
  }

  root.append(h('div',{class:'th-content'},status,detail),dialog);
  queueMicrotask(async()=>{
    if (!live()) return;
    const input=messageNumber(query.get('seq')?.split(',')[0]);
    if (busy(initial.job) || initial.job?.retry?.expiresAt>Date.now() && input===initial.job.seqs[0]) showJob(initial.job);
    if (query.has('run')) void openStudy(query.get('run'),Number(query.get('goal')),true,messageNumber(query.get('message')));
    else if (query.has('seq')) void select(input,{restore:true});
    else if (items.length) void openStudy(items[0].id);
    else {
      showTitle(t("正在读取消息…"));
      await samples();
      if (!live() || selection) return;
      const first=triggers.matches[0] ?? triggers.audit[0];
      if (first) void select(first.seq);
      else showTitle(t("从会话、活动轨迹或「查找消息」中选择一条消息。"));
    }
  });
  return root;
}
