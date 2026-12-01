import React from 'react';
import { useBlog } from '../../../blog-components';
import { Fig, Chip, RefChip, RAW_TOKEN, REF_AUTO } from './base.jsx';

/* Seal journey: one new token through one turn, in seven steps.
 *
 * Wide layout: a CSS grid with three lane bands (you and your tools / the
 * gateway and Server / the model provider). Steps and arrows are grid items,
 * so an arrow always spans exactly the gap row between the two steps it joins,
 * whatever height the (localized) text gives those rows. Arrow color says what
 * travels: red = the real value, green = a reference. The dashed edge row is
 * the line only references cross.
 *
 * Narrow layout (container under 690px; below that the three-column
 * steps get too tight for the chips in English): the same DOM, which is already in
 * reading order, stacks as one column; each step shows its lane as a tag.
 * A container query is used because the article column, not the viewport,
 * decides how much room the figure has; SJ_NARROW is also emitted under a
 * viewport media query for browsers without container queries. */

const SJ_NARROW = `
  .ovs-sj__legend { padding: 12px 16px 10px; }
  .ovs-sj__grid { display: flex; flex-direction: column; padding: 12px 16px 16px; }
  .ovs-sj__band, .ovs-sj__lane, .ovs-sj__gap, .ovs-sj__edge, .ovs-sj__h34 { display: none; }
  .ovs-sj__edge-label { align-self: stretch; justify-self: auto; max-width: none; margin: 10px 0 0; padding: 4px 0 0 34px; border-top: 1px dashed var(--ovs-mute); background: none; font-size: 11.5px; color: var(--ovs-mute); text-wrap: pretty; }
  .ovs-sj__step { margin: 0; }
  .ovs-sj__step--l3 { background: var(--ovs-bg-2); }
  .ovs-sj__lane-tag { display: block; margin-bottom: 4px; font-size: 11px; line-height: 1.45; color: var(--ovs-mute); }
  .ovs-sj__lane-tag--l2 { color: var(--ovs-accent); }
  .ovs-sj__s7b { align-self: stretch; }
  .ovs-sj__c { margin: 0; min-height: 30px; }
  .ovs-sj__c i { left: 22px; }
  .ovs-sj__c b { left: 32px; background: none; }
  .ovs-sj__c34 { display: block; }
  .ovs-sj__ref { padding: 8px 0 0; }
`;

export const SEAL_JOURNEY_CSS = `
.ovs-sj { container-type: inline-size; container-name: ovs-sj; }
.ovs-sj__legend { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 18px; padding: 14px 20px 12px; border-bottom: 1px solid var(--ovs-line); font-size: 12px; line-height: 1.5; color: var(--ovs-mute); }
.ovs-sj__k { display: inline-flex; align-items: center; gap: 7px; }
.ovs-sj__sw { width: 22px; border-top: 2px solid; flex: none; }
.ovs-sj__sw--raw { border-color: var(--ovs-raw); }
.ovs-sj__sw--ref { border-color: var(--ovs-ref); }
.ovs-sj__dir { position: relative; display: inline-block; width: 9px; height: 16px; flex: none; }
.ovs-sj__dir::before { content: ''; position: absolute; left: 4px; top: 1px; bottom: 1px; border-left: 1.5px solid var(--ovs-ink); }
.ovs-sj__dir::after { content: ''; position: absolute; left: 0; border: 4.5px solid transparent; }
.ovs-sj__dir--down::after { bottom: 0; border-top: 6px solid var(--ovs-ink); border-bottom: 0; }
.ovs-sj__dir--up::after { top: 0; border-bottom: 6px solid var(--ovs-ink); border-top: 0; }

.ovs-sj__grid { display: grid; grid-template-columns: 128px repeat(13, minmax(0, 1fr)) 4px; column-gap: 6px; position: relative; }
.ovs-sj__band { grid-column: 1 / -1; }
.ovs-sj__band--1 { grid-row: 1; }
.ovs-sj__band--2 { grid-row: 3; border-top: 1px solid var(--ovs-line); }
.ovs-sj__band--3 { grid-row: 5 / 7; background: var(--ovs-bg-2); }
.ovs-sj__lane { grid-column: 1; padding: 14px 4px 14px 20px; align-self: start; }
.ovs-sj__lane--1 { grid-row: 1; }
.ovs-sj__lane--2 { grid-row: 3; }
.ovs-sj__lane--3 { grid-row: 5; }
.ovs-sj__lane-name { font-family: var(--th-font-display); font-size: 14.5px; font-weight: 500; line-height: 1.35; color: var(--ovs-ink); word-break: keep-all; overflow-wrap: anywhere; }
.ovs-sj__lane--2 .ovs-sj__lane-name { color: var(--ovs-accent); }
.ovs-sj__lane-sub { display: block; margin-top: 4px; font-size: 12px; line-height: 1.45; color: var(--ovs-mute); }
.ovs-sj__lane-tag { display: none; }
.ovs-sj__gap { grid-row: 2; grid-column: 1 / -1; height: 22px; }
.ovs-sj__edge { grid-row: 4; grid-column: 1 / -1; position: relative; min-height: 44px; }
.ovs-sj__edge::before { content: ''; position: absolute; left: 0; right: 0; top: 50%; border-top: 1px dashed var(--ovs-mute); opacity: 0.8; }
.ovs-sj__edge-label { position: relative; z-index: 3; grid-row: 4; grid-column: 1 / span 3; align-self: center; justify-self: start; max-width: calc(100% - 14px); margin-left: 14px; padding: 2px 6px; background: var(--ovs-bg); font-size: 12px; line-height: 1.45; color: var(--ovs-ink); text-wrap: balance; }

.ovs-sj__step { position: relative; z-index: 1; margin: 14px 0; padding: 9px 8px 10px 10px; background: var(--ovs-bg); border: 1px solid var(--ovs-line); border-radius: 3px; font-size: 12.5px; line-height: 1.6; color: var(--ovs-ink); overflow-wrap: anywhere; }
.ovs-sj__step--l2 { border-top: 2px solid var(--ovs-accent); }
.ovs-sj__n { display: inline-flex; align-items: center; justify-content: center; width: 19px; height: 19px; margin-right: 6px; border: 1px solid var(--ovs-ink); border-radius: 50%; font-family: var(--th-font-mono); font-size: 11px; line-height: 1; vertical-align: 1px; }
.ovs-sj__step--l2 .ovs-sj__n { background: var(--ovs-accent); border-color: var(--ovs-accent); color: var(--ovs-on-accent); }
.ovs-sj__step .ovs-chip { font-size: 10.5px; white-space: nowrap; padding: 1px 4px 2px; letter-spacing: -0.02em; }
.ovs-sj__code { font-family: var(--th-font-mono); font-size: 11.5px; white-space: nowrap; }
.ovs-sj__nw { white-space: nowrap; }
.ovs-sj__s1 { grid-row: 1; grid-column: 2 / span 4; }
.ovs-sj__s2 { grid-row: 3; grid-column: 2 / span 4; }
.ovs-sj__s3 { grid-row: 5; grid-column: 2 / span 3; }
.ovs-sj__s4 { grid-row: 5; grid-column: 6 / span 3; }
.ovs-sj__s5 { grid-row: 3; grid-column: 6 / span 4; }
.ovs-sj__s6 { grid-row: 1; grid-column: 8 / span 4; }
.ovs-sj__s7 { grid-row: 3; grid-column: 10 / span 4; }
.ovs-sj__s7b { grid-row: 5; grid-column: 10 / span 4; align-self: start; }

.ovs-sj__h34 { grid-row: 5; grid-column: 5; align-self: center; position: relative; height: 12px; margin: 0 2px; color: var(--ovs-ref); }
.ovs-sj__h34::before { content: ''; position: absolute; left: 0; right: 5px; top: 5px; border-top: 1.5px solid currentColor; }
.ovs-sj__h34::after { content: ''; position: absolute; right: 0; top: 1.5px; border: 4.5px solid transparent; border-left: 6px solid currentColor; border-right: 0; }

.ovs-sj__c { position: relative; z-index: 2; margin: -14px 0; min-height: 36px; }
.ovs-sj__c i { position: absolute; left: 50%; top: 0; bottom: 0; border-left: 1.5px solid currentColor; }
.ovs-sj__c i::after { content: ''; position: absolute; left: -5.25px; border: 4.5px solid transparent; }
.ovs-sj__c--down i::after { bottom: -1px; border-top: 6px solid currentColor; border-bottom: 0; }
.ovs-sj__c--up i::after { top: -1px; border-bottom: 6px solid currentColor; border-top: 0; }
.ovs-sj__c b { position: absolute; left: calc(50% + 6px); top: 50%; transform: translateY(-50%); font-weight: 400; font-size: 11px; line-height: 1; white-space: nowrap; background: var(--ovs-bg); padding: 2px 3px; }
.ovs-sj__c--raw { color: var(--ovs-raw); }
.ovs-sj__c--ref { color: var(--ovs-ref); }
.ovs-sj__c12 { grid-row: 2; grid-column: 3; }
.ovs-sj__c23 { grid-row: 4; grid-column: 4; }
.ovs-sj__c45 { grid-row: 4; grid-column: 7; }
.ovs-sj__c56 { grid-row: 2; grid-column: 9; }
.ovs-sj__c67 { grid-row: 2; grid-column: 11; }
.ovs-sj__c77 { grid-row: 4; grid-column: 12; }
.ovs-sj__c34 { display: none; }

.ovs-sj__ref { grid-row: 6; grid-column: 2 / -2; padding: 0 0 16px; font-size: 12px; line-height: 1.9; }
.ovs-sj__ref .ovs-eyebrow { margin-right: 8px; white-space: nowrap; }
.ovs-sj__ref .ovs-chip { font-size: 11.5px; }

@container ovs-sj (max-width: 689.98px) {${SJ_NARROW}}
/* Without container queries: card width is the viewport minus 32 to 48px. */
@supports not (container-type: inline-size) {
  @media (max-width: 739.98px) {${SJ_NARROW}}
}
`;

const SHORT_REF = '{{ov_privacy:…}}';

/** Lane names: the wide layout's row titles and the narrow layout's step tags. */
const LANES = {
  1: { zh: '你和你的工具', en: 'You and your tools' },
  2: { zh: 'OpenViking 网关和 Server', en: 'OpenViking Gateway and Server' },
  3: { zh: '模型服务商', en: 'Model provider' },
};

function Arrow({ id, dir, kind, label }) {
  return (
    <div className={`ovs-sj__c ovs-sj__${id} ovs-sj__c--${dir} ovs-sj__c--${kind}`} aria-hidden="true">
      <i /><b>{label}</b>
    </div>
  );
}

function Step({ id, lane, n, children }) {
  const { t } = useBlog();
  return (
    <div className={`ovs-sj__step ovs-sj__step--l${lane} ovs-sj__${id}`}>
      <span className={`ovs-sj__lane-tag ovs-sj__lane-tag--l${lane}`}>{t(LANES[lane])}</span>
      {n ? <span className="ovs-sj__n">{n}</span> : null}
      {children}
    </div>
  );
}

export function SealJourney() {
  const { t } = useBlog();
  const RAW = t({ zh: '真值', en: 'real value' });
  const REF = t({ zh: '引用', en: 'reference' });
  return (
    <Fig
      label={t({
        zh: '一个新 token 在网关里走完一轮：用户贴入的真值经网关交给 Server 封存成引用，模型只收到引用并把它写进工具调用，网关换回真值交给本地工具执行，工具输出再封存一次后才回到模型。',
        en: 'One new token through one turn: the real value you paste goes through the gateway to the Server, which seals it into a reference. The model receives only the reference and writes it into a tool call; the gateway swaps the real value back in for your local tool, and the tool output is sealed again before it returns to the model.',
      })}
      foot={t({
        zh: <>一个新 token 走完一轮。真值只在你的机器和 <span className="ovs-sj__nw">OpenViking 之间出现。</span></>,
        en: <>One new token through one turn. The real value only ever travels between your machine and <span className="ovs-sj__nw">OpenViking.</span></>,
      })}
    >
      <div className="ovs-sj">
        <div className="ovs-sj__legend">
          <span className="ovs-sj__k"><span className="ovs-sj__dir ovs-sj__dir--down" />{t({ zh: '去往模型', en: 'Toward the model' })}</span>
          <span className="ovs-sj__k"><span className="ovs-sj__dir ovs-sj__dir--up" />{t({ zh: '回到你', en: 'Back to you' })}</span>
          <span className="ovs-sj__k"><span className="ovs-sj__sw ovs-sj__sw--raw" />{t({ zh: '真值在传', en: 'Real value in transit' })}</span>
          <span className="ovs-sj__k"><span className="ovs-sj__sw ovs-sj__sw--ref" />{t({ zh: '引用在传', en: 'Reference in transit' })}</span>
        </div>

        <div className="ovs-sj__grid">
          <div className="ovs-sj__band ovs-sj__band--1" />
          <div className="ovs-sj__band ovs-sj__band--2" />
          <div className="ovs-sj__band ovs-sj__band--3" />
          <div className="ovs-sj__gap" />
          <div className="ovs-sj__edge" />

          <div className="ovs-sj__lane ovs-sj__lane--1">
            <div className="ovs-sj__lane-name">{t(LANES[1])}</div>
            <span className="ovs-sj__lane-sub">{t({ zh: <>客户端，<br />这里用的是真值</>, en: 'The client, where the real value is used' })}</span>
          </div>
          <div className="ovs-sj__lane ovs-sj__lane--2">
            <div className="ovs-sj__lane-name">{t(LANES[2])}</div>
            <span className="ovs-sj__lane-sub">{t({ zh: '封存层', en: 'The sealing layer' })}</span>
          </div>
          <div className="ovs-sj__lane ovs-sj__lane--3">
            <div className="ovs-sj__lane-name">{t(LANES[3])}</div>
            <span className="ovs-sj__lane-sub">{t({ zh: '只见到引用', en: 'Sees only references' })}</span>
          </div>

          <Step id="s1" lane={1} n={1}>
            {t({ zh: '你把 token 贴进对话', en: 'You paste a token into the chat' })} <Chip kind="raw">{RAW_TOKEN}</Chip>
          </Step>
          <Arrow id="c12" dir="down" kind="raw" label={RAW} />
          <Step id="s2" lane={2} n={2}>
            {t({
              zh: <>网关把请求里的文本交给 Server 封存：新 token 登记为 <span className="ovs-sj__nw"><span className="ovs-sj__code">auto/github-6t8f24</span>，</span><span className="ovs-sj__nw">换成引用</span></>,
              en: <>The gateway sends the request text to the Server to seal: the new token is stored as <span className="ovs-sj__code">auto/github-6t8f24</span> and replaced with a reference</>,
            })}
          </Step>
          <div className="ovs-sj__edge-label">{t({ zh: '打开封存后，越过这条线的只有引用', en: 'With sealing on, only references cross this line' })}</div>
          <Arrow id="c23" dir="down" kind="ref" label={REF} />
          <Step id="s3" lane={3} n={3}>
            {t({ zh: '模型收到引用和一段说明', en: 'The model receives the reference and a note' })} <Chip kind="ref">{SHORT_REF}</Chip>
          </Step>
          <div className="ovs-sj__h34" aria-hidden="true" />
          <Arrow id="c34" dir="down" kind="ref" label={REF} />
          <Step id="s4" lane={3} n={4}>
            {t({ zh: '模型在工具调用里写引用：', en: 'The model writes the reference into a tool call: ' })}<span className="ovs-sj__code">curl … Bearer</span> <Chip kind="ref">{SHORT_REF}</Chip>
          </Step>
          <Arrow id="c45" dir="up" kind="ref" label={REF} />
          <Step id="s5" lane={2} n={5}>
            {t({
              zh: '网关向 Server 换回真值，只换工具调用的参数，再交给客户端',
              en: 'The gateway gets the real value back from the Server, in tool-call arguments only, and hands the call to the client',
            })}
          </Step>
          <Arrow id="c56" dir="up" kind="raw" label={RAW} />
          <Step id="s6" lane={1} n={6}>
            {t({ zh: '你的工具带着真值执行', en: 'Your tool runs with the real value' })} <Chip kind="raw">{RAW_TOKEN}</Chip> <span className="ovs-sj__code">HTTP 200</span>
          </Step>
          <Arrow id="c67" dir="down" kind="raw" label={RAW} />
          <Step id="s7" lane={2} n={7}>
            {t({ zh: '工具输出回到网关，再封存一次', en: 'The tool output comes back through the gateway and is sealed again' })}
          </Step>
          <Arrow id="c77" dir="down" kind="ref" label={REF} />
          <Step id="s7b" lane={3}>
            {t({ zh: '模型读到的仍是引用', en: 'The model still reads only the reference' })}
          </Step>

          <div className="ovs-sj__ref">
            <span className="ovs-eyebrow">{t({ zh: '引用全文', en: 'Full reference' })}</span>
            <wbr />
            <RefChip value={REF_AUTO} />
          </div>
        </div>
      </div>
    </Fig>
  );
}
