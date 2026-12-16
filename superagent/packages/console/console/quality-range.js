// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Share readable calendar dates in the page URL. Send absolute bounds to the
// server so an SSH host in another time zone sees the same instants.
export const defaultDays = 7;
export const dayPresets = [1,7,30];

export function localDay(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2,'0');
  return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
}

export function calendarRange(from,to) {
  const midnight = s => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
    const ms = new Date(s+'T00:00:00').getTime();
    return localDay(ms) === s ? ms : NaN;
  };
  const start = midnight(from), last = midnight(to);
  if (!(start >= 0 && last >= start)) return null;
  // A local day can be 23 or 25 hours long.
  const next = new Date(last);
  next.setDate(next.getDate()+1);
  next.setHours(0,0,0,0);
  return {start,end:next.getTime()};
}

// Both the dashboard and the CLI accept the same calendar options.
export function dateOptions({days,from,to}) {
  if (from !== undefined || to !== undefined) {
    return days === undefined ? calendarRange(from,to) : null;
  }
  return days === undefined ? defaultDays : dayPresets.find(n => String(n) === days) ?? null;
}

export function pageRange(query) {
  if (['days','from','to'].some(key => query.getAll(key).length > 1)) return null;
  return dateOptions(Object.fromEntries(query));
}

function rangeHref(page,range,filters) {
  const params = new URLSearchParams();
  const others = filters instanceof URLSearchParams ? Object.fromEntries(filters) : filters;
  if (others.view) params.set('view',others.view);
  if (typeof range === 'number') {
    if (range !== defaultDays) params.set('days',range);
  } else {
    params.set('from',localDay(range.start));
    params.set('to',localDay(range.end-1));
  }
  for (const [key,value] of Object.entries(others)) {
    if (!['view','days','from','to'].includes(key) && value != null && value !== '') params.set(key,value);
  }
  return page+(params.size ? '?'+params : '');
}

export function qualityHref(range,filters = {}) {
  return rangeHref('#/quality',range,filters);
}

// The comparison expands inline on the same dashboard. Keep an explicit
// match=all so opening a message survives refresh and clearing its filters.
export function screeningHref(range,filters = {}) {
  return qualityHref(range,{...filters,match:filters.match || 'all'});
}

export function historyHref(range = defaultDays,filters = {}) {
  return rangeHref('#/task-history',range,filters);
}

// A Worker link identifies one specific input and round. Never apply it
// to a different message, a multi-input selection or a saved review.
export function workerSelection(params) {
  const worker=params.get('worker'), round=params.get('round');
  if (params.has('run') || !/^[1-9]\d{0,15}$/.test(params.get('seq')) ||
      !/^t\d{1,6}$/.test(worker) || (round != null && !/^[1-9]\d{0,8}$/.test(round))) return {};
  return {worker, round:round || undefined};
}

// A message can belong to several tasks. Carry just the coordinates of
// the one it was opened from. Never use a return URL supplied by the page.
function taskSelection(params) {
  const run=params.get('run'), seq=params.get('seq');
  const goal=params.get('goal'), focus=params.get('focus'), origin=params.get('origin');
  const point={};
  if (/^[A-Z]t?\d{1,16}(?:-\d{1,16})?$/.test(focus)) {
    point.focus=focus;
    if (/^[1-9]\d{0,15}$/.test(origin)) point.origin=origin;
  }
  const evidence = params.get('evidence');
  if (/^[1-9]\d{0,15}$/.test(evidence)) point.evidence=evidence;
  if (run) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(run)) return null;
    const message=params.get('message');
    return {run,goal:/^[1-9]\d{0,5}$/.test(goal)?goal:'',message:/^[1-9]\d{0,15}$/.test(message)?message:'',...point};
  }
  if (!/^[1-9]\d{0,15}(?:,[1-9]\d{0,15}){0,11}$/.test(seq)) return null;
  return {seq:seq.split(',')[0],...workerSelection(params),...point};
}

function canonicalTask(params) {
  const range=pageRange(params);
  const selection=taskSelection(params);
  return range && selection ? historyHref(range,selection) : null;
}

export function withTask(messageHref,taskHref) {
  if (!taskHref) return messageHref;
  const task=canonicalTask(new URLSearchParams(taskHref.split('?')[1]));
  if (!task) return messageHref;
  return messageHref+(messageHref.includes('?')?'&':'?')+'task='+encodeURIComponent(task.split('?')[1]);
}

export function returnTaskHref(query) {
  return query.has('task') ? canonicalTask(new URLSearchParams(query.get('task'))) : null;
}

// Preserve bookmarks, but don't carry any screening judgments to a task.
export function legacyQualityHref(query) {
  const view = query.get('view');
  if (view === 'history') {
    return historyHref(pageRange(query) || defaultDays,taskSelection(query) ?? {});
  }
  if (view !== 'lifecycle') return null;
  const params = new URLSearchParams(query);
  params.delete('view');
  if (!params.get('match')) params.set('match','all');
  return '#/quality?'+params;
}

// A link from the message feed may point outside the rolling window. Use
// the received timestamp (not IM display time) to choose a local week.
export function historyRange(at,window) {
  const {availableStart,availableEnd,start,end}=window;
  if (!(at >= availableStart && at < availableEnd) || (at >= start && at < end)) return defaultDays;
  const day=new Date(at);
  day.setDate(day.getDate()-3);
  const from=localDay(Math.max(availableStart,day.getTime()));
  day.setDate(day.getDate()+6);
  return calendarRange(from,localDay(Math.min(availableEnd-1,day.getTime())));
}

// A selected row or page can be outside the next period. Keep the actual filters.
export function switchRange(range,query,historyPage=false) {
  const params = new URLSearchParams(query);
  if (historyPage || params.get('view')==='history') {
    // Changing dates must never silently select another task. The task
    // view explains missing inputs, or shows the saved review's own dates.
    return historyHref(range,taskSelection(params) ?? {});
  }
  params.delete('page');
  params.delete('seq');
  return qualityHref(range,params);
}

// GET, preview and completed jobs use either a rolling preset or an
// inclusive start and exclusive end in milliseconds, never both.
export function readRange({days,start,end}) {
  if (days !== undefined) {
    return start === undefined && end === undefined && dayPresets.includes(days) ? days : null;
  }
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
    start >= 0 && end > start && Number.isFinite(new Date(end).getTime()) ? {start,end} : null;
}

export function requestRange(query) {
  // Only the caller knows its local timezone. Never interpret a bare date here.
  if (query.has('from') || query.has('to')) return null;
  const values = {};
  for (const key of ['days','start','end']) {
    const entries = query.getAll(key);
    if (!entries.length) continue;
    if (entries.length !== 1 || !/^(?:0|[1-9]\d*)$/.test(entries[0])) return null;
    values[key] = Number(entries[0]);
  }
  return Object.keys(values).length ? readRange(values) : defaultDays;
}

export const rangeFields = range => typeof range === 'number' ? {days:range} : {start:range.start,end:range.end};
export const sameRange = (a,b) => a === b || (typeof a === 'object' && !!a && a.start === b?.start && a.end === b.end);
