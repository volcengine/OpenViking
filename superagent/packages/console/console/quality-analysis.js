// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { periodText } from './quality-dates.js';
import { qualityHref, rangeFields, readRange, sameRange, screeningHref } from './quality-range.js';
import { eventName } from './quality-life.js';
import { modelSettings } from './quality-settings.js';

export function parseSequences(value) {
  const words = value.trim().split(/[\s,，、;；]+/).filter(Boolean);
  if (!words.length || words.some(word => !/^#?[1-9]\d*$/.test(word))) return null;
  const seqs = [...new Set(words.map(word => Number(word.replace(/^#/,''))))];
  return seqs.every(Number.isSafeInteger) ? seqs : null;
}

const running = job => ['running','stopping'].includes(job?.state);
export { message as analysisError };
function message(code) {
  const errors = {
    invalid_study:t("已有分析文件无法读取或版本不匹配，请先备份并检查文件。"),
    invalid_analysis:t("分析范围无效，请检查序号和数量。"),
    analysis_busy:t("当前数据正在预览或分析，请稍后刷新。"),
    analysis_key_required:t("请填写方舟 API Key。"),
    invalid_configuration:t("请填写 ep- 开头的火山方舟接入点 ID。"),
    request_timeout:t("方舟请求超时，请稍后重试。"),
    preview_expired:t("预览已失效，请重新预览后再启动。"),
    study_changed:t("本地结果已更新，请刷新后重新预览。"),
    cleanup_failed:t("未能完成删除，请检查分析目录的权限并刷新页面。"),
    analysis_save_failed:t("未能保存最新结果，请检查本地分析目录是否可写。"),
    invalid_assessment:t("模型回答的格式或引用有误"),
    http_400:t("模型请求参数无效"),http_401:t("模型密钥无效"),http_403:t("没有模型访问权限"),
    http_404:t("模型不可用"),http_429:t("模型请求受限，请稍后再试"),
    request_failed:t("模型请求失败，请检查网络或稍后再试。"),
    forbidden:t("仅本机直连的控制台可发起分析。"),
  };
  return errors[code] ?? t("操作未完成，请检查连接并重试。");
}

function evidence(h,input,trace) {
  const group = (name,items) => items.length ? h('div',{},h('b',{},name),
    items.map(e => h('div',{class:'qa-input-line'},h('span',{class:'muted'},e.id,' · ',
      e.relation ? t("可能相关的请求") : eventName(e),e.seconds < 0 ? ' · '+t("提前 {0} 秒",-e.seconds) : ''),
      [e.actor,e.task,e.round && t("第 {0} 轮",e.round),e.text].filter(Boolean).join(' · ')))) : null;
  return h('div',{class:'qa-input-packet'},
    trace && group(t("用户为什么这么说？只看这条消息和之前的记录"),
      [...trace.requests.flatMap(r=>[r,...r.actions]),trace.message]),
    input && group(t("助手应该怎么做？先看请求和前面的对话"),[...input.before,input.message]),
    input && group(t("助手实际做了什么？再看操作和后续对话"),[...input.actionsForM,...input.otherMessages].sort((a,b)=>a.seconds-b.seconds)),
    input && group(t("模型发现可能的问题时，再核对这些记录"),input.extra),
    h('details',{},h('summary',{},t("查看脱敏后的数据字段")),h('pre',{},JSON.stringify({current:input,feedback:trace},null,2))));
}

export function estimateCalls(rows) {
  const current = rows.filter(row=>!row.traceOnly).length;
  const traces = rows.filter(row=>row.feedback).length;
  const max = current*3+traces;
  return {min:current*2+traces,max,retried:max*2};
}

function sourceHelp(h) {
  return h('details',{class:'qa-data-help'},
    h('summary',{},t("如何分析其他数据？")),
    h('p',{},t("本机实例可从左侧切换，分析使用页面所选时间范围。远程连接只能查看结果，需先把数据归档到本机。")),
    h('p',{},t("已有 Vika 归档时，在 superagent 目录下启动另一个本机控制台。归档须包含 raw/manifest.json 和 index/superagent.sqlite3。")),
    h('code',{},'node packages/console/src/console/archive.mjs "/path/to/archive" 0'),
    h('p',{},t("将路径换成你的归档目录，打开命令输出的地址，进入「质量分析」。")));
}

function replyChecks(h,client,trace,onchange) {
  const choices = [
    ['auto',t("只查疑似反馈"),t("先用规则找出可能的纠正、催问、不满等反馈。")],
    ['all',t("检查所有真人消息"),t("逐条检查，包括规则可能漏掉的反馈。")],
  ];
  const totals = {}, details = {};
  const hint = h('span',{class:'muted'});
  const field = h('fieldset',{class:'qa-checks'},
    h('legend',{},t("检查之前的回复")),
    h('div',{class:'muted'},t("两种方式都会分析这次处理。对下面选定的消息，模型还会检查助手之前的回复和操作。")),
    h('div',{class:'qa-check-options'},choices.map(([value,title,description])=>{
      const id = 'qa-check-'+value;
      totals[value] = h('strong',{id:id+'-total'});
      details[value] = h('span',{class:'qa-check-detail',id:id+'-detail','aria-live':'polite'});
      return h('label',{},
        h('input',{type:'radio',name:'qa-check',value,checked:value === (trace === 'all' ? 'all' : 'auto'),onchange,
          'aria-label':title,'aria-describedby':id+'-total '+id+'-description '+id+'-detail'}),
        h('b',{},title),totals[value],h('span',{class:'muted',id:id+'-description'},description),details[value]);
    })),hint);
  let key, timer, counts, selection, revision = 0;
  const read = () => field.querySelector('input:checked').value;
  function showPlanned(selected) {
    selection = selected;
    if (!counts) return;
    for (const [value] of choices) {
      const {checked,pending} = counts[value];
      const n = value === read() ? selected ?? pending : pending;
      details[value].textContent = t("已查 {0} 条 · 本次预计查 {1} 条",checked.toLocaleString(),n.toLocaleString());
    }
  }
  function refresh(options) {
    // Changing the radio invalidates a preview, but both counts are already
    // known. Ignore responses for an older scope or a dismissed dialog.
    const next = JSON.stringify(options);
    if (next === key) return showPlanned();
    key = next;
    selection = undefined;
    counts = null;
    const current = ++revision;
    clearTimeout(timer);
    const active = () => current === revision && field.isConnected;
    for (const [value] of choices) {
      totals[value].textContent = options ? t("统计中…") : '—';
      details[value].textContent = '';
    }
    hint.textContent = options && !options.ep ? t("填写 EP ID 后，可查看已查和本次要查的条数。") : '';
    if (!options) return;
    timer = setTimeout(async () => {
      if (!active()) return;
      try {
        const summary = await client.counts(options);
        if (!active()) return;
        for (const [value] of choices) {
          const {total,pending} = summary[value];
          totals[value].textContent = t("共 {0} 条",total.toLocaleString());
          if (!options.ep && pending < total) {
            details[value].textContent = t("按当前上限，预计查 {0} 条",pending.toLocaleString());
          }
        }
        if (options.ep) {
          counts = summary;
          showPlanned(selection);
        }
      } catch {
        if (!active()) return;
        key = undefined;
        for (const [value] of choices) totals[value].textContent = '—';
        hint.textContent = t("暂时无法统计，请预览确认数量。");
      }
    },180);
  }
  return {field,refresh,read,showPlanned};
}

export function analysisControls({h,client,access,range,instanceName,time,data,refresh,isCurrent}) {
  const button = (text,onclick,style='qa-reset') => h('button',{type:'button',class:style,onclick},text);
  if (!access) {
    const why = h('section',{class:'panel qa-run',hidden:true},
      h('div',{class:'qa-run-body'},h('b',{},client ? t("此控制台未开放本机分析。") :
        t("远程来源仅支持查看已有结果。")),sourceHelp(h)));
    return {panel:why,trigger:button(t("如何发起分析"),() => { why.hidden = !why.hidden; })};
  }
  let scope = [],scopeLabel = '',filtered = false,job = access.job,version = 0,timer,submitting = false;
  const fromView = () => filtered && scope.length ? 'filtered' : 'latest';
  const trigger = button(t("新建分析"),() => open({mode:fromView()}),'btn primary');
  const settings = button(t("模型设置"),()=>open({mode:fromView(),settingsOnly:true}),'btn small');
  const cleanup = data.studies?.length ? button(t("删除分析"),showCleanup,'btn small') : null;
  const dialog = h('dialog',{id:'quality-analysis',class:'panel qa-run qa-dialog','aria-labelledby':'qa-title'});
  const status = h('section',{class:'panel qa-run',hidden:true});
  const panel = h('div',{class:'qa-run-mount'},dialog,status);
  const live = () => panel.isConnected && isCurrent();
  const top = () => { if (live()) status.scrollIntoView({block:'nearest'}); };
  const close = () => {
    if (submitting) return;
    version++;
    scopeChanged = null;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    status.hidden = true;
    status.replaceChildren();
  };
  dialog.oncancel = event => { event.preventDefault(); close(); };
  for (const opener of [trigger,settings,cleanup].filter(Boolean)) {
    opener.setAttribute('aria-haspopup','dialog');
    opener.setAttribute('aria-controls',dialog.id);
  }
  const heading = (title,action,period = true) => h('div',{class:'panel-head'},h('div',{class:'qa-heading'},
    h('h2',{id:'qa-title'},title),h('span',{class:'muted'},instanceName,period && ' · '+periodText(data,time))),action);
  const warning = text => h('div',{class:'qa-run-error',role:'alert'},text);
  function showCleanup() {
    if (submitting || running(job)) return;
    const picker = h('select',{'aria-label':t("删除范围"),onchange:preview},
      data.studies.map(({id,model})=>h('option',{value:id,selected:id===data.study},model)),
      data.studies.length > 1 && h('option',{value:'all'},t("全部接入点")));
    const details = h('div',{'aria-live':'polite'});
    const cancel = button(t("取消"),close,'btn');
    const remove = button(t("确认删除"),commit,'btn danger');
    let snapshot;
    async function preview() {
      const current = ++version;
      remove.disabled = true;
      details.textContent = t("正在统计分析结果…");
      try {
        const summary = await client.cleanup({study:picker.value});
        if (!live() || current !== version) return;
        snapshot = summary.version;
        details.replaceChildren(h('b',{},summary.results === null ? t("部分分析文件无法读取")
          : t("将删除 {0} 个接入点的 {1} 条分析结果",summary.models,summary.results)),
          h('div',{class:'muted'},t("共 {0} 个文件，约 {1} MB",summary.files,(summary.bytes/1048576).toFixed(2))));
        remove.disabled = !summary.files;
      } catch (error) {
        if (live() && current === version) details.replaceChildren(warning(message(error.code)));
      }
    }
    async function commit() {
      if (submitting || remove.disabled || !live()) return;
      submitting = picker.disabled = cancel.disabled = remove.disabled = true;
      try {
        await client.cleanup({study:picker.value,version:snapshot,confirm:true});
        if (!live()) return;
        dialog.close();
        history.replaceState(history.state,'',qualityHref(range));
        refresh();
      } catch (error) {
        details.replaceChildren(warning(message(error.code)));
      } finally {
        submitting = picker.disabled = cancel.disabled = false;
      }
    }
    dialog.classList.add('qa-config-only');
    dialog.replaceChildren(heading(t("删除分析"),null,false),
      h('div',{class:'qa-run-body qa-cleanup'},h('label',{},t("删除范围"),picker),details,
        h('div',{},t("将删除所选接入点所有日期的分析结果、复测结果和自动保存的评测输入。原始消息、运行轨迹和规则筛查不受影响。")),
        h('div',{class:'qa-switch'},warning(t("删除后无法恢复。")),h('div',{class:'life-flex'},cancel,remove))));
    dialog.showModal();
    cancel.focus();
    preview();
  }
  const modes = {latest:t("所选日期内的消息"),filtered:t("当前筛选结果"),manual:t("指定消息序号"),sample:t("按类别抽样")};
  const hints = {
    sample:t("从重点消息、相似的未命中消息、其他命中和随机未命中消息中轮流抽取。"),
    latest:t("按收到时间从新到旧选取，包含未命中规则的消息。"),
    filtered:t("按当前筛选顺序跨页选取，修改筛选后请重新预览。"),
    manual:t("支持多个序号，用空格或逗号分隔。可以指定规则未命中的消息。"),
  };
  let scopeChanged;
  function setSelection(rows,label,isFiltered = false) {
    filtered = isFiltered;
    const next = rows.map(row => row.seq);
    const changed = next.length !== scope.length || next.some((n,i) => n !== scope[i]) || scopeLabel !== label;
    scope = next;
    scopeLabel = label;
    if (changed && panel.isConnected) scopeChanged?.();
  }
  function open({mode = 'latest',seqs = [],repeat = false,includePrivate = false,
    trace = 'auto',supplement = false,expectedStudy,retry = false,settingsOnly = false} = {}) {
    if (submitting || running(job)) { top(); return; }
    version++;
    status.hidden = true;
    const picker = h('select',{'aria-label':t("消息来源")},Object.entries(modes).map(([value,label]) =>
      h('option',{value,selected:value === mode},label)));
    picker.disabled = supplement;
    const size = h('input',{type:'number',min:1,step:1,placeholder:t("全部"),value:mode === 'sample' ? 16 : ''});
    const ids = h('input',{type:'text',placeholder:t("例如 42, 73"),value:seqs.join(', '),autocomplete:'off'});
    const privateBox = h('input',{type:'checkbox',checked:includePrivate});
    const again = h('input',{type:'checkbox',checked:repeat});
    const repeats = h('label',{},again,t("复测已有结果"));
    const limit = h('label',{class:'qa-run-field'},t("最多分析条数"),size);
    const manual = h('label',{class:'qa-run-field qa-run-ids'},t("消息序号"),ids);
    const helper = h('div',{class:'muted'});
    const checks = replyChecks(h,client,trace,update);
    const baseline = expectedStudy ?? (data.lifecycleStudy?.model ? {id:data.study,ep:data.lifecycleStudy.model} : null);
    const model = modelSettings({h,onchange:update});
    const prompt = button(t("预览样本"),preview,'btn primary');
    const feedback = h('div',{'aria-live':'polite'});
    function selectionOptions() {
      const mode = picker.value;
      const seqs = mode === 'manual' ? parseSequences(ids.value) : mode === 'filtered' ? scope : undefined;
      const limit = mode === 'manual' ? seqs?.length : size.value ? Number(size.value) : undefined;
      if ((mode === 'manual' || mode === 'filtered') && !seqs?.length) return null;
      if (mode !== 'manual' && (!size.validity.valid || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)))) return null;
      return {...rangeFields(range),mode,limit,seqs,includePrivate:privateBox.checked,ep:model.valid() ? model.read() : undefined};
    }
    function update() {
      version++;
      feedback.replaceChildren();
      model.onKeyChange(null);
      const name = picker.value;
      manual.hidden = name !== 'manual';
      limit.hidden = !manual.hidden;
      repeats.hidden = !baseline || supplement || !['manual','filtered'].includes(name);
      if (repeats.hidden) again.checked = false;
      checks.field.hidden = supplement || again.checked;
      if (checks.field.isConnected) checks.refresh(checks.field.hidden ? null : selectionOptions());
      prompt.disabled = name === 'filtered' && !scope.length;
      prompt.textContent = t("预览样本");
      helper.textContent = supplement ? t("只补查用户反馈前的回复和操作。保留对这次处理的判断和原来的评测输入。") :
        (name === 'filtered' ? scopeLabel+' · '+t("{0} 条消息",scope.length)+' · ' : '')+
        hints[name]+(again.checked ? ' '+t("用首次分析的记录和模型，重新评估这次处理。") : '');
      if ((again.checked || supplement || retry) && model.read()!==baseline.ep) helper.textContent += ' '+t("请使用原接入点 {0}。",baseline.ep);
    }
    scopeChanged = () => { if (picker.value === 'filtered' && !submitting) update(); };
    picker.onchange = () => {
      // A scope change must not silently turn a new analysis into a repeat.
      size.value = picker.value === 'sample' ? 16 : '';
      again.checked = false;
      update();
    };
    for (const field of [ids,size,privateBox,again]) field.oninput = update;
    const showForm = () => {
      dialog.classList.remove('qa-config-only');
      dialog.replaceChildren(heading(supplement ? t("批量补查之前的回复") : t("新建分析"),button(t("关闭"),close)),
        h('div',{class:'qa-run-body'},
          model.panel,
          h('div',{class:'qa-run-choices'},h('label',{class:'qa-run-field'},t("消息来源"),picker),limit,manual,
            h('label',{},privateBox,t("包含私聊")),repeats),
          helper,checks.field,
          h('div',{class:'muted'},t("日期按收到消息的时间筛选。分析可追踪之后 24 小时内的处理，最晚到数据截止时。")),
          h('div',{class:'qa-run-choices'},h('span',{class:'muted'},t("数量留空时选取全部符合条件的消息。预览不调用模型。")),sourceHelp(h),prompt),
          feedback));
      update();
      if (!dialog.open) dialog.showModal();
      dialog.scrollTop = 0;
      (seqs.length ? ids : picker).focus({preventScroll:true});
    };
    if (settingsOnly) {
      dialog.classList.add('qa-config-only');
      dialog.replaceChildren(heading(t("模型设置"),button(t("关闭"),close)),
        h('div',{class:'qa-run-body'},model.panel,
          h('div',{class:'qa-run-choices'},button(t("下一步，选择消息"),() => {
            if (!model.valid()) { model.warn(); return; }
            showForm();
          },'btn primary'))));
      dialog.showModal();
      model.focusEp();
    } else showForm();

    async function preview() {
      const scope = selectionOptions();
      if (!scope) {
        feedback.replaceChildren(warning(picker.value === 'manual' ? t("请填写有效的正整数序号。") : t("请填写正整数，留空则分析全部符合条件的消息。")));
        return;
      }
      const ep = model.read();
      const locked = again.checked || supplement || retry;
      if ((ep || locked) && !model.valid()) { model.warn(); return; }
      if (locked && ep !== baseline.ep) {
        feedback.replaceChildren(warning(t("请使用原接入点 {0}。",baseline.ep)));
        return;
      }
      const token = ++version;
      const options = {...scope,repeat:again.checked,trace:again.checked ? undefined : checks.read()};
      model.onKeyChange(null);
      checks.showPlanned();
      prompt.disabled = true;
      prompt.textContent = t("正在提取上下文…");
      feedback.replaceChildren(h('progress',{'aria-label':t("正在提取上下文…")}));
      try {
        const plan = await client.preview(options);
        if (!live() || token !== version) return;
        if ((locked && plan.study !== baseline.id) || (supplement && plan.rows.some(row=>!row.traceOnly))) {
          feedback.replaceChildren(warning(t("未找到原接入点的对应结果，请重新分析。")));
          return;
        }
        feedback.replaceChildren(selection(plan,options,token,model,checks.showPlanned));
        feedback.scrollIntoView({block:'nearest'});
      } catch (error) {
        if (live() && token === version) feedback.replaceChildren(warning(message(error.code)));
      } finally {
        if (token === version) {
          prompt.disabled = false;
          prompt.textContent = t("重新预览");
        }
      }
    }
  }

  function selection(plan,options,token,model,showPlanned) {
    const {skipped,known,rows} = plan;
    const withoutActions = trace => trace && !trace.requests.some(r=>r.actions.length);
    const checkStats = h('span',{});
    function updateChecks(chosen) {
      const traces = chosen.filter(r=>r.feedback);
      const extra = traces.filter(r=>r.traceOnly).length;
      const limited = traces.filter(r=>withoutActions(r.feedback)).length;
      checkStats.hidden = !traces.length;
      checkStats.textContent = [
        extra === traces.length ? t("只补查之前的回复 · {0} 条",extra) : t("检查之前的回复 · {0} 条",traces.length),
        extra > 0 && extra < traces.length && t("其中 {0} 条只补查之前的回复",extra),
        limited > 0 && t("{0} 条没找到之前的回复或操作",limited),
      ].filter(Boolean).join(' · ');
      showPlanned(traces.length);
    }
    if (!plan.id || !rows.length) updateChecks(rows);
    const stats = h('div',{class:'qa-run-stats'},
      h('b',{},t("候选 {0} 条",plan.candidates)),
      !!known.length && h('span',{},t("跳过已有结果 {0} 条",known.length)),
      checkStats,
      !!skipped.private && h('span',{},t("排除私聊 {0} 条",skipped.private)),
      !!skipped.sensitive && h('span',{},t("敏感内容 {0} 条",skipped.sensitive)),
      !!skipped.unknown && h('span',{},t("未知会话 {0} 条",skipped.unknown)),
      !!skipped.missing && h('span',{},t("缺少记录或超出时间范围 {0} 条",skipped.missing)),
      !!skipped.unverified && h('span',{},t("缺少可复测的结论 {0} 条",skipped.unverified)),
      !!plan.remaining && h('span',{},t("本次未抽取 {0} 条",plan.remaining)));
    const knownLinks = known.length && (options.mode === 'manual' || !rows.length) ?
      h('div',{class:'life-flex'},
        h('a',{class:'life-link',href:screeningHref(range,{study:plan.study,seq:known[0]})},t("查看已有结果")),
        button(t("改为复测"),() => open({mode:'manual',seqs:known,includePrivate:options.includePrivate,
          repeat:true,expectedStudy:{id:plan.study,ep:plan.ep}}))) : null;
    if (!rows.length) return h('div',{class:'qa-preview-box'},stats,knownLinks,
      h('p',{},t("没有需要调用模型的消息。请调整来源、时间范围或私聊选项。")));
    const selected = new Set(rows.map(r => r.seq));
    const all = h('input',{type:'checkbox',checked:true});
    const meter = h('strong',{}), estimate = h('span',{class:'muted'});
    const list = h('div',{class:'qa-run-list'});
    const errorBox = h('div',{});
    const start = button('',submit,'btn primary');
    const disclosure = h('input',{type:'checkbox',onchange:syncStart});
    const pager = h('div',{class:'qa-pager',hidden:rows.length<=50});
    let page = 0;
    function renderPage(next) {
      page = next;
      list.replaceChildren();
      list.scrollTop = 0;
      if (!pager.hidden) {
        const prev = button(t("上一页"),()=>renderPage(page-1));
        const more = button(t("下一页"),()=>renderPage(page+1));
        prev.disabled = page === 0;
        more.disabled = (page+1)*50 >= rows.length;
        pager.replaceChildren(prev,(page+1)+' / '+Math.ceil(rows.length/50),more);
      }
      for (const row of rows.slice(page*50,(page+1)*50)) renderItem(row);
    }
    function renderItem({seq,input,at,cohort,traceOnly,feedback}) {
      const check = h('input',{type:'checkbox',checked:selected.has(seq),hidden:!plan.id,'aria-label':t("选择消息 #{0}",seq),
        onchange:() => { if (check.checked) selected.add(seq); else selected.delete(seq); resetConsent(); }});
      const tag = ({control:t("相似的未命中消息"),priority:t("重点命中"),signal:t("其他命中"),audit:t("随机抽查")})[cohort];
      const payload = h('details',{},h('summary',{},h('b',{},'#'+seq),
        h('span',{class:'qa-run-date'},time(at,{date:true})),
        (input ?? feedback).chat === 'private' && h('span',{class:'chip'},t("私聊")),
        feedback && h('span',{class:'qa-trace-tag'},traceOnly ? t("仅补查之前的回复") : t("也检查之前的回复")),
        withoutActions(feedback) && h('span',{class:'qa-run-tag'},t("没有找到之前的操作")),
        tag && h('span',{class:'qa-run-tag'},tag),
        h('span',{class:'qa-run-line'},(input ?? feedback).message.text),h('span',{class:'life-link'},t("查看片段"))));
      payload.ontoggle = () => { if (payload.open && !payload.querySelector('.qa-input-packet')) payload.append(evidence(h,input,feedback)); };
      list.append(h('div',{class:'qa-run-row'},check,payload));
    }
    renderPage(0);
    if (!plan.id) return h('div',{class:'qa-preview-box'},stats,
      h('div',{class:'life-flex'},h('span',{class:'muted'},t("仅本机预览。填写 EP ID 后重新预览，才能跳过已有结果并开始分析。")),
        button(t("填写 EP ID"),model.focusEp)),list,pager);
    all.onchange = () => {
      selected.clear();
      if (all.checked) for (const row of rows) selected.add(row.seq);
      renderPage(page);
      resetConsent();
    };
    function resetConsent() {
      disclosure.checked = false;
      sync();
    }
    function sync() {
      const n = selected.size;
      all.checked = n === rows.length;
      all.indeterminate = !!n && n < rows.length;
      const chosen = rows.filter(r=>selected.has(r.seq));
      meter.textContent = t("已选 {0} / {1} 条",n,rows.length);
      updateChecks(chosen);
      const calls = estimateCalls(chosen);
      estimate.textContent = calls.min === calls.max ? t("预计调用 {0} 次，含重试最多 {1} 次",calls.min,calls.retried) :
        t("预计调用 {0}–{1} 次，含重试最多 {2} 次",calls.min,calls.max,calls.retried);
      start.textContent = plan.repeat ? t("开始复测 {0} 条",n) :
        n && chosen.every(r=>r.traceOnly) ? t("开始补查 {0} 条",n) : t("开始分析 {0} 条",n);
      syncStart();
    }
    function syncStart() {
      start.disabled = !selected.size || !disclosure.checked || !model.hasKey();
      needKey.hidden = model.hasKey();
    }
    const needKey = button(t("请先填写 API Key"),model.focus);
    model.onKeyChange(()=>{ disclosure.checked = false; syncStart(); });
    sync();
    async function submit() {
      if (!live() || start.disabled || submitting || token !== version) return;
      if (!model.hasKey()) { syncStart(); return; }
      // Some autofill tools update the field without an input event. Never
      // send a credential to a preview bound to a different EP.
      if (model.read() !== plan.ep) {
        errorBox.replaceChildren(warning(message('preview_expired')));
        disclosure.checked = false;
        sync();
        return;
      }
      submitting = true;
      const controls = [...panel.querySelectorAll('button,input,select')].filter(el => !el.disabled);
      for (const el of controls) el.disabled = true;
      const credential = model.confirmedKey();
      errorBox.replaceChildren();
      start.textContent = t("正在启动…");
      try {
        const response = await client.start({previewId:plan.id,seqs:[...selected],key:credential,confirm:true});
        if (!live()) return;
        showJob(response.job);
        top();
      } catch (error) {
        if (!live()) return;
        // A lost acknowledgement does not prove the server did not start it.
        const state = await client.status().catch(() => null);
        if (!live()) return;
        if (state?.job && state.job.id !== job?.id) { showJob(state.job); return; }
        errorBox.replaceChildren(warning(message(error.code)));
        for (const el of controls) el.disabled = false;
        disclosure.checked = false;
        sync();
      } finally { submitting = false; }
    }
    return h('div',{class:'qa-preview-box'},stats,knownLinks,
      h('div',{class:'qa-switch'},h('label',{},all,t("全选"),meter),estimate),list,pager,
      h('div',{class:'qa-run-note'},t("火山方舟"),' · ',h('b',{},plan.ep),' · ',
        t("请核对将发给模型的内容。"),
        rows.some(r=>r.feedback) && t("检查之前的回复时，模型看不到后续补救。"),
        rows.some(r=>!r.traceOnly) && t("如果这次处理可能有问题，模型会再检查一次。")),
      h('div',{class:'qa-run-confirm'},
        needKey,h('label',{},disclosure,t("我确认可将所选片段发送至上述模型服务，并知悉可能产生费用。")),start),errorBox);
  }

  function showJob(next) {
    version++;
    scopeChanged = null;
    clearTimeout(timer);
    job = next;
    const busy = running(job);
    trigger.disabled = busy;
    settings.disabled = busy;
    if (cleanup) cleanup.disabled = busy;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    status.hidden = false;
    const titles = {running:t("分析中"),stopping:t("正在停止"),done:t("分析完成"),
      failed:t("分析失败"),partial:t("部分完成"),stopped:t("已停止")};
    const completed = new Set(job.error ? job.saved : job.completed);
    const retry = busy ? [] : job.seqs.filter(n => !completed.has(n));
    const succeeded = job.saved?.length ?? 0;
    const info = h('div',{class:'qa-run-progress'},
      h('b',{},titles[job.state]),
      h('span',{},job.model),
      h('span',{},modes[job.mode],job.repeat && ' · '+t("复测")),
      h('span',{class:'muted'},time(job.startedAt,{date:true})),
      h('span',{},busy ? t("已处理 {0} / {1} 条",job.completed.length+job.failed.length,job.total) :
        t("已保存 {0} / {1} 条",succeeded,job.total)),
      !!job.failed.length && h('span',{class:'qa-run-error'},t("失败 {0} 条",job.failed.length)),
      !!job.traced && h('span',{},t("检查之前的回复 · 已完成 {0} 条",job.traced)),
      h('span',{class:'muted'},t("{0} 次调用",job.calls),' · ',job.tokens.toLocaleString(),' Tokens'));
    const feedback = h('div',{'aria-live':'polite'});
    const cancel = button(t("停止分析"),async () => {
      cancel.disabled = true;
      const current = ++version;
      clearTimeout(timer);
      try {
        const response = await client.cancel(job.id);
        if (live() && current === version) showJob(response.job);
      } catch (error) {
        if (live() && current === version) {
          cancel.disabled = false;
          feedback.replaceChildren(warning(message(error.code)));
          poll();
        }
      }
    },'btn small');
    cancel.disabled = job.state === 'stopping';
    const actions = h('div',{class:'life-flex'},
      busy && cancel,
      !busy && !!succeeded && h('a',{class:'life-link',href:screeningHref(readRange(job),{study:job.study,seq:job.saved[0]})},t("查看分析结果 ›")),
      !busy && !!retry.length && sameRange(readRange(job),range) && button(t("重新预览未完成的 {0} 条",retry.length),() =>
        open({mode:'manual',seqs:retry,repeat:job.repeat,trace:job.trace,retry:true,expectedStudy:{id:job.study,ep:job.model}})),
      !busy && button(t("收起"),close));
    status.replaceChildren(h('div',{class:'qa-run-body'},h('div',{class:'qa-switch'},info,actions),
      busy && h('progress',{max:job.total,value:job.completed.length+job.failed.length,'aria-label':t("分析进度")}),
      busy && h('div',{class:'muted'},t("离开页面后，分析会在本机继续。结果分批保存，刷新页面即可查看。停止分析会保留已完成的结果。")),
      job.error && warning(message(job.error)),
      job.failed.length > 0 && h('div',{class:'qa-run-error'},job.failed.map(f =>
        '#'+f.seq+' '+(f.observed ? t("这次的结果已保存，检查之前的回复失败")+' · ' : '')+message(f.reason)).join(' · ')),
      feedback));
    function poll() {
      const current = version;
      timer = setTimeout(async () => {
        if (!live() || current !== version) return;
        try {
          const {job:status} = await client.status();
          if (!live() || current !== version) return;
          if (!status || status.id !== job.id || !running(status)) {
            showJob(status ?? {...job,state:'stopped'});
            refresh();
          } else showJob(status);
        } catch {
          if (!live() || current !== version) return;
          feedback.replaceChildren(warning(t("暂时无法读取进度，请刷新页面确认。")),button(t("刷新"),refresh));
        }
      },document.hidden ? 5000 : 1500);
    }
    if (busy) poll();
  }
  if (job) showJob(job);
  return {
    panel,trigger,settings,cleanup,setSelection,
    openFiltered(rows,label) {
      setSelection(rows,label,true);
      open({mode:'filtered'});
    },
    openPending(rows) {
      open({mode:'manual',seqs:rows.map(row=>row.seq),supplement:true});
    },
  };
}
