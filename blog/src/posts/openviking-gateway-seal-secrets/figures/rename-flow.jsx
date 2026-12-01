import React from 'react';
import { useBlog } from '../../../blog-components';
import { Fig, Chip, RefChip, RAW_TOKEN, REF_AUTO, REF_CRED } from './base.jsx';

/* Rename flow: three moments (A stored automatically, B privacy_upsert with the
 * reference as the value, C moved under the proper name) on two sides (the
 * model's side, the Server). Three columns on wide cards; below 560px of card
 * width each moment stacks into model cell, then Server cell. The container
 * rules are repeated under a viewport media query for browsers without
 * container queries. */

/* Stacked layout (card under 560px): each moment becomes model cell, then Server cell. */
const RF_STACK = `
  .ovs-rf__grid { grid-template-columns: minmax(0, 1fr); }
  .ovs-rf__colhead { display: none; }
  .ovs-rf__step { padding: 14px 16px 6px; border-bottom: 0; display: flex; align-items: baseline; gap: 10px; }
  .ovs-rf__step-name { margin-top: 0; }
  .ovs-rf__cell { padding: 12px 16px 14px; }
  .ovs-rf__cell--server { border-left: 0; }
  .ovs-rf__cell--model.ovs-rf__last { border-bottom: 1px solid var(--ovs-line); }
  .ovs-rf__stamp { display: block; margin-bottom: 4px; }
`;
const RF_SMALL = `
  .ovs-rf__code { font-size: 11px; padding: 8px; }
`;

export const RENAME_FLOW_CSS = `
.ovs-rf { container-type: inline-size; container-name: ovs-rf; }
.ovs-rf__grid { display: grid; grid-template-columns: 120px minmax(0, 1.4fr) minmax(0, 1fr); }
.ovs-rf__colhead { padding: 14px 18px 10px; border-bottom: 1px solid var(--ovs-line); display: flex; align-items: baseline; gap: 4px 10px; flex-wrap: wrap; min-width: 0; }
.ovs-rf__colhead--model { background: var(--ovs-bg-2); }
.ovs-rf__colhead--server { border-left: 1px solid var(--ovs-line); }
.ovs-rf__who { font-family: var(--th-font-display); font-size: 17px; font-weight: 500; line-height: 1.4; }
.ovs-rf__step { padding: 16px 8px 16px 18px; border-bottom: 1px solid var(--ovs-line); min-width: 0; }
.ovs-rf__step-n { display: block; font-family: var(--th-font-display); font-size: 22px; line-height: 1; color: var(--ovs-accent); }
.ovs-rf__step-name { display: block; font-family: var(--th-font-display); font-size: 15px; font-weight: 500; line-height: 1.4; margin-top: 8px; text-wrap: balance; }
.ovs-rf__step-name .ovs-mono { font-size: 13px; font-weight: 400; }
.ovs-rf__cell { padding: 16px 18px 18px; border-bottom: 1px solid var(--ovs-line); font-size: 14px; line-height: 1.8; overflow-wrap: anywhere; min-width: 0; }
.ovs-rf__cell--model { background: var(--ovs-bg-2); }
.ovs-rf__cell--server { border-left: 1px solid var(--ovs-line); }
.ovs-rf__last { border-bottom: 0; }
.ovs-rf__stamp { display: none; text-transform: none; letter-spacing: 0.04em; }
.ovs-rf__title { display: block; font-family: var(--th-font-display); font-size: 15px; font-weight: 500; line-height: 1.5; margin-bottom: 6px; }
.ovs-rf__title .ovs-mono { font-weight: 400; font-size: 0.92em; }
.ovs-rf__note { display: block; color: var(--ovs-mute); font-size: 13px; line-height: 1.7; text-wrap: pretty; }
.ovs-rf__note--after { margin-top: 6px; }
.ovs-rf__entry { font-family: var(--th-font-mono); font-size: 12.5px; line-height: 1.7; padding: 6px 10px; border: 1px solid var(--ovs-line); border-radius: 3px; background: var(--ovs-bg); margin: 6px 0; }
.ovs-rf__path { color: var(--ovs-ink); }
.ovs-rf__k { color: var(--ovs-mute); }
.ovs-rf__entry--gone { border-style: dashed; background: transparent; }
.ovs-rf__entry--gone .ovs-rf__path { text-decoration: line-through; color: var(--ovs-mute); margin-right: 6px; }
.ovs-rf__gone-tag { display: inline-block; font-family: var(--th-font-body); font-size: 11px; color: var(--ovs-mute); white-space: nowrap; }
.ovs-rf__code { font-family: var(--th-font-mono); font-size: 12px; line-height: 1.7; background: var(--ovs-code-bg); color: var(--ovs-ink); border: 1px solid var(--ovs-line); border-radius: 3px; padding: 8px 10px; margin: 8px 0 6px; white-space: pre-wrap; overflow-wrap: anywhere; }
/* nw: description runs that may wrap on some widths; nb: never wraps. */
.ovs-rf__nw, .ovs-rf__nb { white-space: nowrap; }
.ovs-rf__gwline { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; }
.ovs-rf__gw { display: inline-flex; align-items: center; padding: 1px 10px 2px; background: var(--ovs-accent); color: var(--ovs-on-accent); border-radius: 999px; font-size: 12px; line-height: 1.6; white-space: nowrap; }

@container ovs-rf (max-width: 559px) {${RF_STACK}}
/* The two description lines stay unbroken only where they fit. */
@container ovs-rf (min-width: 560px) and (max-width: 739px) {
  .ovs-rf__nw { white-space: inherit; }
}
@container ovs-rf (max-width: 399px) {${RF_SMALL}}
@container ovs-rf (max-width: 344px) {
  .ovs-rf__nw { white-space: inherit; }
}
/* Without container queries (card width is about the viewport minus 32px):
   stack on phones, smaller code below 432px, and let the description wrap. */
@supports not (container-type: inline-size) {
  .ovs-rf__nw { white-space: inherit; }
  @media (max-width: 591px) {${RF_STACK}}
  @media (max-width: 431px) {${RF_SMALL}}
}
`;

function Entry({ path }) {
  return (
    <div className="ovs-rf__entry">
      <span className="ovs-rf__path">{path}</span><br />
      <span className="ovs-rf__k">token =</span> <Chip kind="raw">{RAW_TOKEN}</Chip>
    </div>
  );
}

export function RenameFlow() {
  const { t } = useBlog();
  const modelSide = t({ zh: '模型这一侧', en: "The model's side" });
  const serverSide = t({ zh: 'Server 里', en: 'Inside the Server' });
  const modelStamp = <span className="ovs-eyebrow ovs-rf__stamp">{modelSide}</span>;
  const serverStamp = <span className="ovs-eyebrow ovs-rf__stamp">{serverSide}</span>;

  return (
    <Fig
      label={t({
        zh: '模型只拿着引用：Server 先把 token 真值登记在临时名字 auto/github-6t8f24 下，模型调用 privacy_upsert 时把引用本身当作值传入，Server 再把真值挪到 credential/github 并删掉临时条目，模型这一侧自始至终只出现引用。',
        en: 'The model only ever holds references. The Server first stores the token\'s real value under the temporary name auto/github-6t8f24; the model calls privacy_upsert with the reference itself as the value; the Server then moves the real value to credential/github and deletes the temporary entry. Only references appear on the model\'s side throughout.',
      })}
      foot={t({
        zh: '描述是模型看了项目里的部署脚本后自己写的。整个过程中，模型这一侧只出现过引用。',
        en: "The model wrote the description itself after reading the project's deploy script. Throughout, only references ever appeared on the model's side.",
      })}
    >
      <div className="ovs-rf">
        <div className="ovs-rf__grid">
          <div className="ovs-rf__colhead"><span className="ovs-eyebrow">{t({ zh: '时刻', en: 'Step' })}</span></div>
          <div className="ovs-rf__colhead ovs-rf__colhead--model">
            <span className="ovs-rf__who">{modelSide}</span>
            <span className="ovs-eyebrow">{t({ zh: '只有引用', en: 'references only' })}</span>
          </div>
          <div className="ovs-rf__colhead ovs-rf__colhead--server">
            <span className="ovs-rf__who">{serverSide}</span>
            <span className="ovs-eyebrow">{t({ zh: '真值存在这里', en: 'the real value lives here' })}</span>
          </div>

          {/* A */}
          <div className="ovs-rf__step">
            <span className="ovs-rf__step-n">A</span>
            <span className="ovs-rf__step-name">{t({ zh: '自动登记', en: 'Stored automatically' })}</span>
          </div>
          <div className="ovs-rf__cell ovs-rf__cell--model">
            {modelStamp}
            <span className="ovs-rf__title">{t({ zh: '只看到引用', en: 'Sees only a reference' })}</span>
            {t({ zh: '消息里的 token 已经是引用：', en: 'The token in the message is already a reference:' })}<br />
            <RefChip value={REF_AUTO} />
            <span className="ovs-rf__note ovs-rf__note--after">
              {t({ zh: '后面附一段说明：请把这个 token 存到一个正式的名字下。', en: 'A note follows it: save this token under a proper name.' })}
            </span>
          </div>
          <div className="ovs-rf__cell ovs-rf__cell--server">
            {serverStamp}
            <span className="ovs-rf__title">{t({ zh: '用临时名字存下', en: 'Stored under a temporary name' })}</span>
            <Entry path="auto/github-6t8f24" />
          </div>

          {/* B */}
          <div className="ovs-rf__step">
            <span className="ovs-rf__step-n">B</span>
            <span className="ovs-rf__step-name">
              {t({ zh: '调用', en: 'Calls' })} <span className="ovs-mono">privacy_<wbr />upsert</span>
            </span>
          </div>
          <div className="ovs-rf__cell ovs-rf__cell--model">
            {modelStamp}
            <span className="ovs-rf__title">
              {t({
                zh: <>调用 <span className="ovs-mono">privacy_upsert</span>，把引用当作值</>,
                en: <>Calls <span className="ovs-mono">privacy_upsert</span> with the reference as the value</>,
              })}
            </span>
            <div className="ovs-rf__code">
              {'{"category": "credential",\n "target_key": "github",\n "values": {"token":\n    "'}
              <RefChip value={REF_AUTO} />
              {'"},\n "description":\n   '}
              <span className="ovs-rf__nw">"GitHub PAT used by <span className="ovs-rf__nb">acme-site</span></span>
              {'\n    '}
              <span className="ovs-rf__nw">deploy.sh (scopes: repo, read:org){'"}'}</span>
            </div>
            <div className="ovs-rf__gwline">
              <span className="ovs-rf__gw">{t({ zh: '网关', en: 'Gateway' })}</span>
              <span className="ovs-rf__note">
                {t({ zh: '这是 OpenViking 工具，引用原样放行', en: 'An OpenViking tool, so the reference passes through unchanged' })}
              </span>
            </div>
          </div>
          <div className="ovs-rf__cell ovs-rf__cell--server">
            {serverStamp}
            <span className="ovs-rf__title">{t({ zh: '认出这是自己条目的引用', en: 'Recognizes a reference to its own entry' })}</span>
            <Entry path="auto/github-6t8f24" />
          </div>

          {/* C */}
          <div className="ovs-rf__step ovs-rf__last">
            <span className="ovs-rf__step-n">C</span>
            <span className="ovs-rf__step-name">{t({ zh: '挪到正式名字', en: 'Moved to the proper name' })}</span>
          </div>
          <div className="ovs-rf__cell ovs-rf__cell--model ovs-rf__last">
            {modelStamp}
            <span className="ovs-rf__title">{t({ zh: '拿回新的引用，此后一直用它', en: 'Gets a new reference back and uses it from then on' })}</span>
            <RefChip value={REF_CRED} />
          </div>
          <div className="ovs-rf__cell ovs-rf__cell--server ovs-rf__last">
            {serverStamp}
            <span className="ovs-rf__title">{t({ zh: '真值挪到正式名字下', en: 'Real value moved under the proper name' })}</span>
            <Entry path="credential/github" />
            <div className="ovs-rf__entry ovs-rf__entry--gone">
              <span className="ovs-rf__path">auto/github-6t8f24</span>
              <span className="ovs-rf__gone-tag">{t({ zh: '临时条目已删除', en: 'temporary entry deleted' })}</span>
            </div>
          </div>
        </div>
      </div>
    </Fig>
  );
}
