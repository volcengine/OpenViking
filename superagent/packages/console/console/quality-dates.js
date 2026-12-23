// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { calendarRange, dayPresets, localDay, switchRange } from './quality-range.js';

export function periodText({start,end},time) {
  if (start >= end) return t("所选日期没有可用数据");
  const at = ms => new Date(ms).getFullYear()+'-'+time(ms,{date:true});
  return at(start)+' – '+at(end-1);
}

export function datePicker(h,range,data,options=false) {
  const opts = typeof options === 'object' && options !== null ? options : { historyPage: Boolean(options) };
  const historyPage = Boolean(opts.historyPage);
  const popoverId = opts.popoverId || 'qa-dates';
  const readQuery = opts.currentQuery || (() => new URLSearchParams(location.hash.split('?')[1]));
  const custom = typeof range === 'object';
  // Read the latest filters when applying. Both views edit them in-place.
  const select = next => {
    const href = switchRange(next,readQuery(),historyPage);
    if (opts.onSelect) opts.onSelect(href);
    else location.hash = href;
  };
  const preset = n => h('button',{type:'button',class:range === n && 'active',
    'aria-pressed':String(range === n),onclick:()=>select(n)},t("{0} 天",n));
  const bar = h('div',{class:'seg-pill qa-ranges'},dayPresets.map(preset));
  if (!Number.isFinite(data.availableEnd)) return bar;

  const min = data.availableStart ? localDay(data.availableStart) : undefined;
  const max = localDay(data.availableEnd-1);
  const first = localDay(custom ? range.start : data.start);
  const last = localDay((custom ? range.end : data.end)-1);
  const field = value => h('input',{type:'date',value,min,max,required:true});
  const from = field(first), to = field(last);
  const error = h('div',{class:'qa-date-error',role:'alert'});
  const apply = h('button',{type:'submit',class:'btn small primary'},t("应用"));
  const validate = () => {
    const reversed = from.value && to.value && from.value > to.value;
    const outside = input => input.validity.rangeOverflow || input.validity.rangeUnderflow;
    error.textContent = reversed ? t("结束日期不能早于开始日期") :
      outside(from) || outside(to) ? t("日期超出可用范围") : '';
    apply.disabled = !from.validity.valid || !to.validity.valid || !!reversed;
  };
  const form = h('form',{id:popoverId,class:'qa-dates',popover:'auto','aria-label':t("自定义日期"),
    onbeforetoggle:event => {
      if (event.newState !== 'open') return;
      form.reset();
      validate();
      const rect = bar.getBoundingClientRect();
      form.style.setProperty('--qa-top',rect.bottom+6+'px');
      form.style.setProperty('--qa-right',Math.max(8,window.innerWidth-rect.right)+'px');
    },
    oninput:validate,
    onsubmit:event => {
      event.preventDefault();
      const next = calendarRange(from.value,to.value);
      if (!next || apply.disabled) return;
      form.hidePopover();
      select(next);
    }},
    h('div',{class:'qa-date-fields'},h('label',{},t("开始日期"),from),h('label',{},t("结束日期"),to)),
    error,
    h('div',{class:'muted'},t("按本地日期筛选收到的消息，包含首尾两天。"),
      min && h('div',{},t("可选范围 {0} 至 {1}",min,max))),
    h('div',{class:'qa-date-actions'},
      h('button',{type:'button',class:'btn small',onclick:()=>form.hidePopover()},t("取消")),apply));
  const label = first === last ? first : first+' – '+last;
  const compact = first.slice(0,4) === last.slice(0,4) && first !== last
    ? first.slice(5)+' – '+last.slice(5) : label;
  bar.append(h('button',{type:'button',class:custom && 'active',popovertarget:form.id,
    'aria-label':t("自定义日期"),'aria-pressed':String(custom),title:custom ? label : null},
    custom ? compact : t("自定义日期"),h('i',{'aria-hidden':true})));
  return h('div',{class:'qa-period'},bar,form);
}
