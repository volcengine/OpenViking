import React from 'react';
import { useBlog } from '../../../blog-components';
import { Fig, Chip, RefChip, Seam, RAW_TOKEN, REF_AUTO, REF_CRED } from './base.jsx';

/* Seal pair: one message seen on both sides of the gateway.
 * Top pane = what goes into the gateway, Seam = the gateway, bottom pane = what comes out.
 * The pane the model sees (or writes) sits on the darker paper (`model`). */

export const SEAL_PAIR_CSS = `
.ovs-pair__pane { padding: 18px 20px 20px; }
.ovs-pair__pane--model { background: var(--ovs-bg-2); }
.ovs-pair__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; margin-bottom: 10px; }
.ovs-pair__who { font-family: var(--th-font-display); font-size: 17px; font-weight: 500; line-height: 1.4; color: var(--ovs-ink); }
.ovs-pair__body { font-size: 15px; line-height: 1.85; color: var(--ovs-ink); overflow-wrap: break-word; }
.ovs-pair__nb { white-space: nowrap; }
.ovs-pair__body--mono { font-family: var(--th-font-mono); font-size: 13px; line-height: 1.9; }
@media (max-width: 480px) {
  .ovs-pair__pane { padding: 14px 14px 16px; }
  .ovs-pair .ovs-seam { padding-left: 14px; padding-right: 14px; }
  .ovs-pair .ovs-foot { padding-left: 14px; padding-right: 14px; }
  .ovs-pair__body--mono { font-size: 12px; }
}
`;

const RAW = { kind: 'raw', text: RAW_TOKEN };
const AUTO = { kind: 'ref', text: REF_AUTO };
const CRED = { kind: 'ref', text: REF_CRED };

function Body({ parts, mono }) {
  return (
    <div className={`ovs-pair__body${mono ? ' ovs-pair__body--mono' : ''}`}>
      {parts.map((p, i) => {
        if (typeof p === 'string') return <React.Fragment key={i}>{p}</React.Fragment>;
        if (p.kind === 'nb') return <span key={i} className="ovs-pair__nb">{p.text}</span>;
        if (p.kind === 'ref') return <RefChip key={i} value={p.text} />;
        return <Chip key={i} kind={p.kind}>{p.text}</Chip>;
      })}
    </div>
  );
}

function Pane({ who, eyebrow, body, mono, model }) {
  return (
    <div className={`ovs-pair__pane${model ? ' ovs-pair__pane--model' : ''}`}>
      <div className="ovs-pair__head">
        <span className="ovs-pair__who">{who}</span>
        <span className="ovs-eyebrow">{eyebrow}</span>
      </div>
      <Body parts={body} mono={mono} />
    </div>
  );
}

function SealPair({ label, top, seam, bottom, foot }) {
  return (
    <Fig className="ovs-pair" label={label} foot={foot}>
      <Pane {...top} />
      <Seam tag={seam.tag} note={seam.note} />
      <Pane {...bottom} />
    </Fig>
  );
}

const TAG_SEAL = { zh: 'OpenViking 网关 · 封存', en: 'OpenViking Gateway · seal' };
const TAG_UNSEAL = { zh: 'OpenViking 网关 · 换回真值', en: 'OpenViking Gateway · unseal' };

export function SealPairMessage() {
  const { t } = useBlog();
  const text = t({
    zh: 'deploy.sh 一直 401。用这个新 token 调一下 http://127.0.0.1:8787/whoami，看它能不能用：',
    en: 'deploy.sh keeps returning 401. Try this new token against http://127.0.0.1:8787/whoami and see if it works: ',
  });
  return (
    <SealPair
      label={t({
        zh: '同一条用户消息在网关两侧的对照：客户端发出的版本带着 token 原文，网关发给模型的版本里 token 被换成了 ov_privacy 引用，其余文字相同。',
        en: 'The same user message on both sides of the gateway: the version the client sends carries the token in plain text; in the version the gateway forwards to the model, the token is replaced by an ov_privacy reference and the rest of the text is unchanged.',
      })}
      top={{
        who: t({ zh: '你敲下的', en: 'What you typed' }),
        eyebrow: t({ zh: '客户端 → 网关', en: 'client → gateway' }),
        body: [text, RAW],
      }}
      seam={{ tag: t(TAG_SEAL), note: t({ zh: 'token 换成引用', en: 'token swapped for a reference' }) }}
      bottom={{
        who: t({ zh: '模型收到的', en: 'What the model receives' }),
        eyebrow: t({ zh: '网关 → 模型', en: 'gateway → model' }),
        body: [text, AUTO],
        model: true,
      }}
      foot={t({
        zh: '录制自 pi 经 OpenViking 网关的一次真实请求。token 是随机生成的假值，只显示前 8 位。',
        en: 'Recorded from a real request pi sent through OpenViking Gateway. The message was typed in Chinese and is translated here. The token is a randomly generated fake; only its first 8 characters are shown.',
      })}
    />
  );
}

/* Kept as unbreakable runs so narrow screens wrap at the spaces between arguments. */
const CURL_HEAD = ['curl -sS -o /tmp/whoami_body.txt -w ', { kind: 'nb', text: '"HTTP %{http_code}\\n"' }, ' -H ', { kind: 'nb', text: '"Authorization: Bearer' }, ' '];
const CURL_TAIL = '" http://127.0.0.1:8787/whoami';

export function SealPairToolCall() {
  const { t } = useBlog();
  return (
    <SealPair
      label={t({
        zh: '同一条工具调用在网关两侧的对照：模型写出的 curl 命令里是 ov_privacy 引用，网关交给客户端执行的版本里引用被换回了 token 真值。',
        en: 'The same tool call on both sides of the gateway: the curl command the model writes contains an ov_privacy reference; in the version the gateway hands to the client to run, the reference has been turned back into the real token.',
      })}
      top={{
        who: t({ zh: '模型写的', en: 'What the model wrote' }),
        eyebrow: t({ zh: '模型 → 网关', en: 'model → gateway' }),
        body: [...CURL_HEAD, AUTO, CURL_TAIL],
        mono: true,
        model: true,
      }}
      seam={{ tag: t(TAG_UNSEAL), note: t({ zh: '只换工具调用的参数', en: 'only tool-call arguments are swapped' }) }}
      bottom={{
        who: t({ zh: 'pi 执行的', en: 'What pi runs' }),
        eyebrow: t({ zh: '网关 → 客户端', en: 'gateway → client' }),
        body: [...CURL_HEAD, RAW, CURL_TAIL],
        mono: true,
      }}
      foot={t({
        zh: '只保留了 curl 这一段。测试服务只认真 token，返回 HTTP 200。',
        en: 'Only the curl part is shown. The test service accepts only the real token, and it returned HTTP 200.',
      })}
    />
  );
}

export function SealPairEnv() {
  const { t } = useBlog();
  return (
    <SealPair
      label={t({
        zh: '同一个 .env 文件的两个视角：磁盘上保存的是 token 真值，模型通过工具读到的那一行里是 ov_privacy 引用。',
        en: 'Two views of the same .env file: on disk it holds the real token, while the line the model reads through a tool contains an ov_privacy reference.',
      })}
      top={{
        who: t({ zh: '磁盘上的 .env', en: 'The .env on disk' }),
        eyebrow: t({ zh: '工具结果 → 网关', en: 'tool result → gateway' }),
        body: ['GITHUB_TOKEN=', RAW],
        mono: true,
      }}
      seam={{ tag: t(TAG_SEAL), note: t({ zh: '工具输出里的已登记值照样替换', en: 'registered values in tool output are replaced too' }) }}
      bottom={{
        who: t({ zh: '模型读到的', en: 'What the model reads' }),
        eyebrow: t({ zh: '网关 → 模型', en: 'gateway → model' }),
        body: ['GITHUB_TOKEN=', CRED],
        mono: true,
        model: true,
      }}
      foot={t({
        zh: '部署脚本用磁盘上的真值跑通了；模型从头到尾只见过引用。',
        en: 'The deploy script ran with the real value on disk; the model only ever saw the reference.',
      })}
    />
  );
}
