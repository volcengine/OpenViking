import React from 'react';
import { useBlog } from '../../../blog-components';
import { Fig, Chip, Seam, RAW_TOKEN } from './base.jsx';

/* "18 vs 0": how often the full token string appears in request bodies on
 * each side of the gateway, request by request, for one recorded
 * conversation, plus three re-recordings with other models.
 * The numbers are recorded data; do not edit them. */

/** Occurrences per request on the client side (client → gateway). Model side is 0 for every request. */
const CLIENT_COUNTS = [1, 1, 2, 2, 2, 3, 3, 4];
const MODEL_COUNTS = CLIENT_COUNTS.map(() => 0);

/** Requests are 1-based and inclusive. */
const TURNS = [
  { n: 1, from: 1, to: 4, zh: '用户贴了 token，让 Agent 调接口验证', en: 'User pastes the token and asks the agent to test it against the API' },
  { n: 2, from: 5, to: 6, zh: '写进 .env，跑部署脚本', en: 'Write it to .env, run the deploy script' },
  { n: 3, from: 7, to: 8, zh: '让 Agent 读一遍 .env', en: 'Ask the agent to read .env back' },
];

/** Same three turns, re-recorded with other models. `requests` counts model-side requests. */
const RERECORDS = [
  { requests: 10, client: 28, model: 0 },
  { requests: 12, client: 27, model: 0 },
  { requests: 12, client: 23, model: 0 },
];

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/* Narrow layout (card under 520px): tighter padding, smaller totals, and the
 * turn descriptions move out of the 8-column grid into a list. */
const LC_NARROW = `
  .ovs-lc__pane, .ovs-lc__req, .ovs-lc__rerec { padding-left: 14px; padding-right: 14px; }
  .ovs-lc .ovs-seam { padding-left: 14px; padding-right: 14px; }
  .ovs-lc .ovs-seam__note { display: none; }
  .ovs-lc__grid { gap: 0 5px; }
  .ovs-lc__big { font-size: 36px; }
  .ovs-lc__rg, .ovs-lc__d { display: none; }
  .ovs-lc__tlist { display: block; }
  .ovs-lc__rr { gap: 8px; }
  .ovs-lc__rr-name { min-width: 0; }
`;

/* Smallest phones (card under 340px): each re-recording row puts its request
 * count on a second line so the totals on the right are never pushed out. */
const LC_TIGHT = `
  .ovs-lc__rows { gap: 12px; }
  .ovs-lc__rr { display: grid; grid-template-columns: minmax(0, auto) minmax(12px, 1fr) auto; column-gap: 8px; }
  .ovs-lc__rr-name, .ovs-lc__rr-val { line-height: 1.3; }
  .ovs-lc__rr-req { grid-row: 2; grid-column: 1 / -1; line-height: 1.3; white-space: normal; }
`;

export const LEAK_COUNT_CSS = `
.ovs-lc { container-type: inline-size; container-name: ovs-lc; }
.ovs-lc__pane { padding: 18px 20px 16px; }
.ovs-lc__pane--model { background: var(--ovs-bg-2); padding-top: 14px; }
.ovs-lc__head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
.ovs-lc__head > div:first-child { min-width: 0; flex: 1 1 auto; }
.ovs-lc__who { display: block; font-family: var(--th-font-display); font-size: 17px; font-weight: 500; line-height: 1.4; }
.ovs-lc__head .ovs-eyebrow { display: block; }
.ovs-lc__legend { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--ovs-mute); }
.ovs-lc__big { flex: none; font-family: var(--th-font-display); font-size: 44px; line-height: 1; font-weight: 500; font-variant-numeric: lining-nums; white-space: nowrap; }
.ovs-lc__big small { font-family: var(--th-font-body); font-size: 13px; color: var(--ovs-mute); margin-left: 4px; font-weight: 400; }
.ovs-lc__big--raw { color: var(--ovs-raw); }
.ovs-lc__big--zero { color: var(--ovs-ink); }
.ovs-lc__grid { display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); gap: 0 10px; }
.ovs-lc__col { display: flex; flex-direction: column-reverse; align-items: center; gap: 4px; border-bottom: 1px solid var(--ovs-line); }
.ovs-lc__col--client { height: 106px; padding-bottom: 4px; }
.ovs-lc__col--model { height: 26px; justify-content: flex-start; }
.ovs-lc__m { display: block; width: min(30px, 100%); height: 18px; flex: none; background: var(--ovs-raw-soft); border: 1px solid var(--ovs-raw); border-radius: 2px; }
.ovs-lc__m--key { width: 14px; height: 10px; }
.ovs-lc__n { font-family: var(--th-font-mono); font-size: 12px; line-height: 1; color: var(--ovs-raw); margin-bottom: 2px; }
.ovs-lc__zero { font-family: var(--th-font-mono); font-size: 12px; line-height: 1; color: var(--ovs-mute); padding-bottom: 6px; }
.ovs-lc__req { padding: 12px 20px 14px; }
.ovs-lc__req > .ovs-eyebrow { display: block; margin-bottom: 4px; }
.ovs-lc__idx { text-align: center; font-family: var(--th-font-mono); font-size: 11px; color: var(--ovs-mute); }
.ovs-lc__turns { margin-top: 10px; }
.ovs-lc__turn { position: relative; border-top: 1px solid var(--ovs-mute); padding-top: 5px; font-size: 12px; line-height: 1.45; color: var(--ovs-ink); min-width: 0; }
.ovs-lc__turn::before, .ovs-lc__turn::after { content: ''; position: absolute; top: -5px; height: 5px; border-left: 1px solid var(--ovs-mute); }
.ovs-lc__turn::before { left: 0; }
.ovs-lc__turn::after { right: 0; }
.ovs-lc__turn b, .ovs-lc__tlist b { font-family: var(--th-font-mono); font-weight: 400; font-size: 11px; color: var(--ovs-mute); }
.ovs-lc__turn b { display: block; }
.ovs-lc__tlist { display: none; list-style: none; margin: 8px 0 0; padding: 0; font-size: 12px; line-height: 1.5; }
.ovs-lc__tlist li { text-wrap: pretty; }
.ovs-lc__tlist li + li { margin-top: 2px; }
.ovs-lc__tlist b { margin-right: 8px; }
.ovs-lc__rerec { padding: 14px 20px 16px; border-top: 1px solid var(--ovs-line); }
.ovs-lc__rerec > .ovs-eyebrow { display: block; margin-bottom: 8px; letter-spacing: 0.04em; }
.ovs-lc__rows { display: grid; grid-template-columns: 1fr; gap: 4px; }
.ovs-lc__rr { display: flex; align-items: baseline; gap: 12px; }
.ovs-lc__rr-name { font-size: 13px; min-width: 8em; }
.ovs-lc__rr-req { font-size: 12px; color: var(--ovs-mute); white-space: nowrap; }
.ovs-lc__rr-lead { flex: 1; min-width: 12px; border-bottom: 1px dotted var(--ovs-line); transform: translateY(-3px); }
.ovs-lc__rr-val { font-family: var(--th-font-mono); font-size: 14px; white-space: nowrap; }
.ovs-lc__rr-val .ovs-lc__r { color: var(--ovs-raw); }
.ovs-lc__rr-val .ovs-lc__sep { color: var(--ovs-mute); margin: 0 6px; font-size: 12px; }
@container ovs-lc (max-width: 520px) {${LC_NARROW}}
@container ovs-lc (max-width: 340px) {${LC_TIGHT}}
/* Without container queries: card width is the viewport minus about 32px. */
@supports not (container-type: inline-size) {
  @media (max-width: 552px) {${LC_NARROW}}
  @media (max-width: 372px) {${LC_TIGHT}}
}
`;

export function LeakCount() {
  const { t } = useBlog();
  const clientTotal = sum(CLIENT_COUNTS);
  const modelTotal = sum(MODEL_COUNTS);
  const times = t({ zh: '次', en: 'times' });
  const turnLabel = (turn) => t({ zh: `第${turn.n}轮`, en: `Turn ${turn.n}` });
  const rangeLabel = (turn) => t({ zh: `请求 ${turn.from}–${turn.to}`, en: `requests ${turn.from}–${turn.to}` });

  return (
    <Fig
      className="ovs-lc"
      label={t({
        zh: '同一段录制对话的 8 个模型请求里，客户端发给网关的请求体中 token 原文共出现 18 次，网关发给模型的请求体中出现 0 次；次数随对话历史逐轮累加，换模型重录三次结果同样是 0。',
        en: 'Across the 8 model requests of one recorded conversation, the full token appears 18 times in the request bodies the client sends to the gateway and 0 times in those the gateway sends to the model. The count grows turn by turn with the conversation history; three re-recordings with other models also show 0 on the model side.',
      })}
      foot={t({
        zh: '统计的是请求体里完整 token 字符串出现的次数。每个请求都带着完整的对话历史，所以次数逐轮累加。',
        en: 'Counts are occurrences of the full token string in request bodies. Every request carries the whole conversation history, so the counts add up turn by turn.',
      })}
    >
      <div className="ovs-lc__pane">
        <div className="ovs-lc__head">
          <div>
            <span className="ovs-lc__who">{t({ zh: '客户端发出的', en: 'Sent by the client' })}</span>
            <span className="ovs-eyebrow">{t({ zh: '客户端 → 网关', en: 'client → gateway' })}</span>
            <span className="ovs-lc__legend">
              <span className="ovs-lc__m ovs-lc__m--key" aria-hidden="true" />
              {t({
                zh: <>每格 = 请求体里出现一次<Chip kind="raw">{RAW_TOKEN}</Chip></>,
                en: <>each block = one<Chip kind="raw">{RAW_TOKEN}</Chip>in a request body</>,
              })}
            </span>
          </div>
          <div className="ovs-lc__big ovs-lc__big--raw">{clientTotal}<small>{times}</small></div>
        </div>
        <div className="ovs-lc__grid">
          {CLIENT_COUNTS.map((count, i) => (
            <div className="ovs-lc__col ovs-lc__col--client" key={i}>
              {Array.from({ length: count }, (_, j) => (
                <span className="ovs-lc__m" aria-hidden="true" key={j} />
              ))}
              <span className="ovs-lc__n">{count}</span>
            </div>
          ))}
        </div>
      </div>

      <Seam
        tag={t({ zh: 'OpenViking 网关 · 封存', en: 'OpenViking Gateway · seal' })}
        note={t({ zh: '每个 token 换成引用', en: 'every token becomes a reference' })}
      />

      <div className="ovs-lc__pane ovs-lc__pane--model">
        <div className="ovs-lc__head">
          <div>
            <span className="ovs-lc__who">{t({ zh: '模型收到的', en: 'Received by the model' })}</span>
            <span className="ovs-eyebrow">{t({ zh: '网关 → 模型', en: 'gateway → model' })}</span>
          </div>
          <div className="ovs-lc__big ovs-lc__big--zero">{modelTotal}<small>{times}</small></div>
        </div>
        <div className="ovs-lc__grid">
          {MODEL_COUNTS.map((count, i) => (
            <div className="ovs-lc__col ovs-lc__col--model" key={i}>
              <span className="ovs-lc__zero">{count}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="ovs-lc__req">
        <span className="ovs-eyebrow">{t({ zh: '模型请求', en: 'Model requests' })}</span>
        <div className="ovs-lc__grid ovs-lc__idx">
          {CLIENT_COUNTS.map((_, i) => <span key={i}>{i + 1}</span>)}
        </div>
        <div className="ovs-lc__grid ovs-lc__turns">
          {TURNS.map((turn) => (
            <div className="ovs-lc__turn" style={{ gridColumn: `${turn.from} / ${turn.to + 1}` }} key={turn.n}>
              <b>{turnLabel(turn)}<span className="ovs-lc__rg"> · {rangeLabel(turn)}</span></b>
              <span className="ovs-lc__d">{t({ zh: turn.zh, en: turn.en })}</span>
            </div>
          ))}
        </div>
        <ul className="ovs-lc__tlist">
          {TURNS.map((turn) => (
            <li key={turn.n}><b>{turnLabel(turn)} · {rangeLabel(turn)}</b>{t({ zh: turn.zh, en: turn.en })}</li>
          ))}
        </ul>
      </div>

      <div className="ovs-lc__rerec">
        <span className="ovs-eyebrow">
          {t({ zh: '同样三轮 · 换模型重录 · 客户端侧 / 模型侧', en: 'Same three turns · re-recorded with other models · client side / model side' })}
        </span>
        <div className="ovs-lc__rows">
          {RERECORDS.map((r, i) => (
            <div className="ovs-lc__rr" key={i}>
              <span className="ovs-lc__rr-name">{t({ zh: `换模型重录 ${i + 1}`, en: `Re-recording ${i + 1}` })}</span>
              <span className="ovs-lc__rr-req">{t({ zh: `${r.requests} 次模型请求`, en: `${r.requests} model requests` })}</span>
              <span className="ovs-lc__rr-lead" aria-hidden="true" />
              <span className="ovs-lc__rr-val">
                <span className="ovs-lc__r">{r.client}</span><span className="ovs-lc__sep">/</span>{r.model}
              </span>
            </div>
          ))}
        </div>
      </div>
    </Fig>
  );
}
