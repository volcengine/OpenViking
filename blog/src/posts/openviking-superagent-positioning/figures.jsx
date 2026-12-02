import React, { useState } from 'react';
import { useBlog } from '../../blog-components';
import { ARCH, MATRIX, LOSSY, EMAIL, INBOX, ROUTER, CLOSING, RUNTIME } from './copy.js';
import { inline } from './inline.jsx';

const pick = (obj, lang) => obj[lang] ?? obj.en;
const PART_KEYS = ['agent', 'channels', 'ov', 'runtime', 'sa'];

/* ------------------------------------------------------------------ 1. architecture */

// Two layouts of the same graph: wide (desktop) and tall (phone).
const WIDE = {
  w: 760, h: 452,
  runtimes: [0, 1, 2].map((i) => ({ x: 118, y: 28 + i * 128, w: 188, h: 104 })),
  sharedOv: { cx: 52, top: 44, h: 196, w: 72, ry: 9, vertical: true },
  ownOv: { cx: 52, cy: 28 + 2 * 128 + 52, w: 72, h: 56, ry: 8 },
  sa: { x: 360, y: 20, w: 60, h: 372, vertical: true },
  ch: { x: 476, y: 20, w: 270, h: 372 },
  chip: (i) => ({ x: 496, y: 64 + i * 64, w: 230, h: 48 }),
  links(L) {
    const s = L.runtimes.map((r) => `M${r.x + r.w} ${r.y + r.h / 2} H${L.sa.x}`);
    s.push(`M${L.sa.x + L.sa.w} ${L.sa.y + L.sa.h / 2} H${L.ch.x}`);
    const raw = [`M${L.ch.x + L.ch.w / 2} ${L.ch.y + L.ch.h} V428 H52 V${L.sharedOv.top + L.sharedOv.h}`];
    const own = L.runtimes.map((r) => `M${52 + 36} ${r.y + r.h / 2} H${r.x}`);
    return { s, raw, own, rawLabel: { x: 330, y: 444 }, sLabel: { x: 448, y: 196, vertical: false } };
  },
};

const TALL = {
  w: 360, h: 566,
  runtimes: [0, 1, 2].map((i) => ({ x: 12 + i * 114, y: 252, w: 108, h: 110 })),
  sharedOv: { cx: 123, top: 392, h: 66, w: 184, ry: 8, vertical: false },
  ownOv: { cx: 294, cy: 425, w: 78, h: 66, ry: 8 },
  sa: { x: 12, y: 168, w: 336, h: 44, vertical: false },
  ch: { x: 12, y: 8, w: 336, h: 124 },
  chip: (i) => (i < 3
    ? { x: 22 + i * 108, y: 40, w: 100, h: 36 }
    : { x: 76 + (i - 3) * 108, y: 84, w: 100, h: 36 }),
  links(L) {
    const s = L.runtimes.map((r) => `M${r.x + r.w / 2} ${L.sa.y + L.sa.h} V${r.y}`);
    s.push(`M${L.ch.x + L.ch.w / 2} ${L.ch.y + L.ch.h} V${L.sa.y}`);
    const raw = [
      `M${L.ch.x} ${L.ch.y + 62} H4 V532 H${L.ownOv.cx}`,
      `M${L.sharedOv.cx} 532 V${L.sharedOv.top + L.sharedOv.h}`,
      `M${L.ownOv.cx} 532 V${L.ownOv.cy + L.ownOv.h / 2}`,
    ];
    const own = L.runtimes.map((r, i) => `M${r.x + r.w / 2} ${r.y + r.h} V${i < 2 ? L.sharedOv.top : L.ownOv.cy - L.ownOv.h / 2}`);
    return { s, raw, own, rawLabel: { x: 180, y: 552 }, sLabel: null };
  },
};

function Cylinder({ cx, cy, label, w = 72, h = 56, ry = 8 }) {
  const x = cx - w / 2; const top = cy - h / 2;
  return (
    <g>
      <path d={`M${x} ${top} v${h} a${w / 2} ${ry} 0 0 0 ${w} 0 v${-h}`} className="osp-a__cyl" />
      <ellipse cx={cx} cy={top} rx={w / 2} ry={ry} className="osp-a__cyl osp-a__cyl-top" />
      <text x={cx} y={cy + 6} className="osp-a__t osp-a__t--strong" textAnchor="middle" fontSize="11">{label}</text>
    </g>
  );
}

function SharedCylinder({ cx, top, h, w, ry, vertical, label, users }) {
  const x = cx - w / 2;
  return (
    <g>
      <path d={`M${x} ${top} v${h} a${w / 2} ${ry} 0 0 0 ${w} 0 v${-h}`} className="osp-a__cyl" />
      <ellipse cx={cx} cy={top} rx={w / 2} ry={ry} className="osp-a__cyl osp-a__cyl-top" />
      {vertical ? (
        <>
          <text x={cx} y={top + 28} className="osp-a__t osp-a__t--strong" textAnchor="middle" fontSize="11">{label}</text>
          <text x={cx} y={top + 52} className="osp-a__t osp-a__t--mute" textAnchor="middle" fontSize="10">{users[0]}</text>
          <line x1={x + 10} y1={top + h / 2} x2={x + w - 10} y2={top + h / 2} stroke="currentColor" strokeOpacity="0.18" strokeDasharray="3 3" />
          <text x={cx} y={top + h - 28} className="osp-a__t osp-a__t--mute" textAnchor="middle" fontSize="10">{users[1]}</text>
        </>
      ) : (
        <>
          <text x={cx} y={top + 24} className="osp-a__t osp-a__t--strong" textAnchor="middle" fontSize="11">{label}</text>
          <text x={cx - w / 4} y={top + 48} className="osp-a__t osp-a__t--mute" textAnchor="middle" fontSize="10">{users[0]}</text>
          <line x1={cx} y1={top + 32} x2={cx} y2={top + h - 8} stroke="currentColor" strokeOpacity="0.18" strokeDasharray="3 3" />
          <text x={cx + w / 4} y={top + 48} className="osp-a__t osp-a__t--mute" textAnchor="middle" fontSize="10">{users[1]}</text>
        </>
      )}
    </g>
  );
}

function ArchSvg({ L, c, active, set, className }) {
  const links = L.links(L);
  const dim = (k) => (active && active !== k ? ' is-dim' : '');
  const on = (k) => (active === k ? ' is-on' : '');
  const hit = (k) => ({
    role: 'button', tabIndex: 0, 'aria-label': c.parts[k].title, 'aria-pressed': active === k,
    onClick: () => set(k), onMouseEnter: () => set(k), onFocus: () => set(k),
    onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); set(k); } },
    className: `osp-a__part${dim(k)}${on(k)}`,
  });
  const rawOn = !active || active === 'ov' || active === 'channels';
  const sumOn = !active || active === 'sa' || active === 'channels' || active === 'agent';
  return (
    <svg viewBox={`0 0 ${L.w} ${L.h}`} className={`osp-a__svg ${className}`} aria-hidden={false}>
      <defs>
        <marker id={`osp-arr-${className}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0 L8 4 L0 8 z" className="osp-a__arrowhead" />
        </marker>
      </defs>
      <g className={`osp-a__raw${rawOn ? '' : ' is-dim'}`}>
        {links.raw.map((d, i) => <path key={i} d={d} />)}
        <text x={links.rawLabel.x} y={links.rawLabel.y} textAnchor="middle" className="osp-a__t osp-a__t--raw">{c.legendRaw}</text>
      </g>
      <g className={`osp-a__sum${sumOn ? '' : ' is-dim'}`}>
        {links.s.map((d, i) => <path key={i} d={d} markerEnd={`url(#osp-arr-${className})`} markerStart={`url(#osp-arr-${className})`} />)}
      </g>
      <g className={`osp-a__own${active === 'ov' || active === 'agent' || !active ? '' : ' is-dim'}`}>
        {links.own.map((d, i) => <path key={i} d={d} />)}
      </g>

      {/* runtimes + agents */}
      {L.runtimes.map((r, i) => (
        <g key={i}>
          <g {...hit('runtime')}>
            <rect x={r.x} y={r.y} width={r.w} height={r.h} rx="10" className="osp-a__box osp-a__box--runtime" />
            <text x={r.x + 12} y={r.y + 22} className="osp-a__t osp-a__t--mute">{c.runtimes[i].place}</text>
          </g>
          <g {...hit('agent')}>
            <rect x={r.x + 10} y={r.y + 38} width={r.w - 20} height={r.h - 50} rx="8" className="osp-a__box osp-a__box--agent" />
            <text x={r.x + r.w / 2} y={r.y + 38 + (r.h - 50) / 2 + 5} textAnchor="middle" className="osp-a__t osp-a__t--strong">{c.runtimes[i].agent}</text>
          </g>
        </g>
      ))}
      <g {...hit('ov')}>
        <SharedCylinder {...L.sharedOv} label={c.ovShared} users={c.ovUsers} />
        <Cylinder {...L.ownOv} label={c.ovOwn} />
      </g>

      {/* SuperAgent band */}
      <g {...hit('sa')}>
        <rect x={L.sa.x} y={L.sa.y} width={L.sa.w} height={L.sa.h} rx="10" className="osp-a__box osp-a__box--sa" />
        <text
          x={L.sa.x + L.sa.w / 2} y={L.sa.y + L.sa.h / 2 + 5} textAnchor="middle"
          className="osp-a__t osp-a__t--sa"
          transform={L.sa.vertical ? `rotate(-90 ${L.sa.x + L.sa.w / 2} ${L.sa.y + L.sa.h / 2})` : undefined}
        >{c.sa}</text>
      </g>

      {/* channels */}
      <g {...hit('channels')}>
        <rect x={L.ch.x} y={L.ch.y} width={L.ch.w} height={L.ch.h} rx="12" className="osp-a__box osp-a__box--ch" />
        <text x={L.ch.x + 14} y={L.ch.y + 22} className="osp-a__t osp-a__t--mute">{c.channelsTitle}</text>
        {c.channels.map((name, i) => {
          const b = L.chip(i);
          return (
            <g key={name}>
              <rect x={b.x} y={b.y} width={b.w} height={b.h} rx="8" className="osp-a__chip" />
              <text x={b.x + b.w / 2} y={b.y + b.h / 2 + 5} textAnchor="middle" className="osp-a__t">{name}</text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}

export function ArchitectureMap() {
  const { lang } = useBlog();
  const c = pick(ARCH, lang);
  const [active, setActive] = useState(null);
  const part = active ? c.parts[active] : null;
  return (
    <figure className="osp-fig osp-a">
      <div className="osp-a__pills" role="toolbar">
        {PART_KEYS.map((k) => (
          <button key={k} type="button" className={`osp-pill${active === k ? ' is-on' : ''}`} aria-pressed={active === k} onClick={() => setActive(active === k ? null : k)}>
            {c.parts[k].label}
          </button>
        ))}
      </div>
      <div className="osp-a__stage">
        <ArchSvg L={WIDE} c={c} active={active} set={setActive} className="wide" />
        <ArchSvg L={TALL} c={c} active={active} set={setActive} className="tall" />
      </div>
      <div className="osp-a__legend">
        <span><i className="osp-line osp-line--raw" />{c.legendRaw}</span>
        <span><i className="osp-line osp-line--sum" />{c.legendSummary}</span>
      </div>
      <div className="osp-a__panel" aria-live="polite">
        {part ? <div className="osp-a__panel-title">{part.title}</div> : null}
        <div className="osp-a__panel-role">{part ? part.role : c.overview}</div>
        {part && part.props.length ? (
          <div className="osp-tags">{part.props.map((p) => <span key={p} className={`osp-tag osp-tag--${active}`}>{p}</span>)}</div>
        ) : null}
      </div>
      <figcaption className="osp-cap">{c.caption}</figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ runtime */

export function RuntimeFigure() {
  const { lang } = useBlog();
  const c = pick(RUNTIME, lang);
  return (
    <figure className="osp-fig osp-rt">
      <div className="osp-rt__shared">{c.shared}</div>
      <div className="osp-rt__row">
        {c.boxes.map((b) => (
          <div key={b.place} className="osp-rt__box">
            <div className="osp-rt__place">{b.place}</div>
            <div className="osp-rt__agent">{b.agent}</div>
            <div className="osp-rt__ov">{c.own}</div>
          </div>
        ))}
      </div>
      <div className="osp-rt__boundary">
        <b>{c.boundary}</b>
        <div className="osp-tags">{c.limits.map((l) => <span key={l} className="osp-tag">{l}</span>)}</div>
      </div>
    </figure>
  );
}

/* ------------------------------------------------------------------ 2. matrix */

export function PropertyMatrix() {
  const { lang } = useBlog();
  const c = pick(MATRIX, lang);
  const cell = (v, side) => (Array.isArray(v)
    ? <div className="osp-tags">{v.map((p) => <span key={p} className={`osp-tag osp-tag--${side}`}>{p}</span>)}</div>
    : v);
  return (
    <figure className="osp-fig osp-m">
      <div className="osp-m__grid">
        <div className="osp-m__head osp-m__corner" />
        <div className="osp-m__head osp-m__head--ov">{c.cols[1]}</div>
        <div className="osp-m__head osp-m__head--sa">{c.cols[2]}</div>
        {c.rows.map(([label, ov, sa]) => (
          <React.Fragment key={label}>
            <div className="osp-m__label">{label}</div>
            <div className="osp-m__cell osp-m__cell--ov" data-col={c.cols[1]}>{cell(ov, 'ov')}</div>
            <div className="osp-m__cell osp-m__cell--sa" data-col={c.cols[2]}>{cell(sa, 'sa')}</div>
          </React.Fragment>
        ))}
      </div>
      <figcaption className="osp-cap">{c.caption}</figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ 3. lossy */

export function LossyFigure() {
  const { lang } = useBlog();
  const c = pick(LOSSY, lang);
  const Side = ({ name }) => (
    <div className="osp-l__side">
      <div className="osp-l__agent">{name}</div>
      <div className="osp-l__ov">
        <div className="osp-l__ov-label">{c.ovLabel}</div>
        {[92, 100, 84, 97, 70, 88, 95, 60].map((w, i) => <i key={i} style={{ width: `${w}%` }} />)}
      </div>
    </div>
  );
  return (
    <figure className="osp-fig osp-l">
      <div className="osp-l__row">
        <Side name={c.left} />
        <div className="osp-l__mid">
          <div className="osp-l__msg-label">{c.messageLabel}</div>
          <div className="osp-l__msg">{c.message}</div>
          <div className="osp-l__arrow" aria-hidden="true">→</div>
          <div className="osp-l__ask">← {c.ask}</div>
        </div>
        <Side name={c.right} />
      </div>
      <figcaption className="osp-cap">{c.caption}</figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ 4. email flow */

export function EmailFlow() {
  const { lang } = useBlog();
  const c = pick(EMAIL, lang);
  const [step, setStep] = useState(0);
  const last = c.steps.length - 1;
  const reached = new Set(c.steps.slice(0, step + 1).map((s) => s.node));
  const current = c.steps[step].node;
  const node = (k, extra = '') => (
    <div className={`osp-e__node osp-e__node--${k}${reached.has(k) ? ' is-reached' : ''}${current === k ? ' is-current' : ''} ${extra}`}>
      {c.nodes[k]}
    </div>
  );
  return (
    <figure className="osp-fig osp-e">
      <div className="osp-e__track" aria-hidden="true">
        {node('mail')}
        <div className="osp-e__fork">
          <div className={`osp-e__lane osp-e__lane--raw${step >= 1 ? ' is-on' : ''}`}>
            <span className="osp-e__wire osp-e__wire--raw" />
            {node('ov')}
            <span className={`osp-e__back${step >= 4 ? ' is-on' : ''}`}>{c.nodes.read} ↘</span>
          </div>
          <div className={`osp-e__lane osp-e__lane--sum${step >= 2 ? ' is-on' : ''}`}>
            <span className="osp-e__wire osp-e__wire--sum" />
            {node('sa')}
            <span className="osp-e__wire osp-e__wire--sum" />
            {node('agent', step >= 4 ? 'is-reached' : '')}
          </div>
        </div>
      </div>
      <ol className="osp-e__steps">
        {c.steps.map((s, i) => (
          <li key={s.tag} className={i === step ? 'is-current' : i < step ? 'is-done' : ''}>
            <button type="button" onClick={() => setStep(i)}>
              <span className="osp-e__tag">{s.tag}</span>
              <span className="osp-e__title">{s.title}</span>
              {i === step ? <span className="osp-e__body">{inline(s.body)}</span> : null}
            </button>
          </li>
        ))}
      </ol>
      <div className="osp-e__ctl">
        <button type="button" className="osp-pill" onClick={() => setStep(Math.max(0, step - 1))} disabled={step === 0}>{c.prev}</button>
        <span className="osp-e__count">{step + 1} / {last + 1}</span>
        <button type="button" className="osp-pill is-on" onClick={() => setStep(step === last ? 0 : step + 1)}>{step === last ? c.replay : c.next}</button>
      </div>
    </figure>
  );
}

/* ------------------------------------------------------------------ 5. inbox toggle */

export function InboxToggle() {
  const { lang } = useBlog();
  const c = pick(INBOX, lang);
  const [mode, setMode] = useState('all');
  return (
    <figure className="osp-fig osp-i">
      <div className="osp-i__top">
        <div className="osp-seg" role="tablist">
          {['all', 'inbox'].map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? 'is-on' : ''} onClick={() => setMode(m)}>
              {c.modes[m]}
            </button>
          ))}
        </div>
        {mode === 'inbox' ? <span className="osp-badge">{c.badge}</span> : null}
      </div>
      <div className="osp-i__cols">
        <div className="osp-i__col">
          <div className="osp-i__h">{c.incomingTitle}</div>
          <ul className="osp-i__list">
            {c.messages.map((m, i) => (
              <li key={i}><span className="osp-i__chat">{m.chat}</span><b>{m.from}</b> {m.text}</li>
            ))}
          </ul>
        </div>
        <div className="osp-i__arrow" aria-hidden="true">→</div>
        <div className={`osp-i__col osp-i__ctx osp-i__ctx--${mode}`}>
          <div className="osp-i__h">{c.contextTitle}</div>
          {mode === 'all' ? (
            <ul className="osp-i__list osp-i__list--flood">
              {c.messages.map((m, i) => <li key={i}><b>{m.from}</b> {m.text}</li>)}
            </ul>
          ) : (
            <div className="osp-i__sum">
              <div className="osp-i__sum-title">{c.summary.title}</div>
              <div className="osp-i__sum-unread">{c.summary.unread}</div>
              <div className="osp-i__sum-h">{c.summary.waitingTitle}</div>
              {c.summary.waiting.map((w) => <div key={w} className="osp-i__wait">{w}</div>)}
              <div className="osp-i__sum-h">{c.summary.fyiTitle}</div>
              {c.summary.fyi.map((w) => <div key={w} className="osp-i__fyi">{w}</div>)}
              <div className="osp-i__arch">{c.archived}</div>
            </div>
          )}
        </div>
      </div>
      <figcaption className="osp-cap">{c.caption}</figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ 6. router / worker */

export function RouterDiagram() {
  const { lang } = useBlog();
  const c = pick(ROUTER, lang);
  return (
    <figure className="osp-fig osp-r">
      <div className="osp-r__flow">
        <div className="osp-r__node osp-r__node--people">{c.people}</div>
        <div className="osp-r__wire">⇅</div>
        <div className="osp-r__node osp-r__node--router">{c.router}</div>
        <div className="osp-r__pipe">{c.pipe}</div>
        <div className="osp-r__workers">
          {c.workers.map((w, i) => <div key={i} className={`osp-r__node osp-r__node--worker${i === 2 ? ' is-temp' : ''}`}>{w}</div>)}
        </div>
      </div>
      <ul className="osp-r__notes">{c.notes.map((n) => <li key={n}>{n}</li>)}</ul>
      <div className="osp-r__escape">
        <b>{c.escapeTitle}</b> {c.escape}
      </div>
    </figure>
  );
}

/* ------------------------------------------------------------------ 7. closing */

export function Closing() {
  const { lang } = useBlog();
  const c = pick(CLOSING, lang);
  return (
    <div className="osp-fig osp-c">
      {c.map((x, i) => (
        <div key={x.q} className={`osp-c__card osp-c__card--${i ? 'sa' : 'ov'}`}>
          <div className="osp-c__q">{x.q}</div>
          <div className="osp-c__who">{x.who}</div>
          <div className="osp-tags">{x.props.map((p) => <span key={p} className={`osp-tag osp-tag--${i ? 'sa' : 'ov'}`}>{p}</span>)}</div>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ styles */

const CSS = `
.osp-fig {
  --osp-ov: color-mix(in oklab, #3d7563 85%, var(--th-ink));
  --osp-sa: color-mix(in oklab, #c07a2c 80%, var(--th-ink));
  --osp-ov-soft: color-mix(in oklab, var(--osp-ov) 12%, var(--th-bg));
  --osp-sa-soft: color-mix(in oklab, var(--osp-sa) 13%, var(--th-bg));
  --osp-line: color-mix(in oklab, var(--th-ink) 16%, var(--th-bg));
  margin: 1.75rem 0;
  color: var(--th-ink);
  font-family: var(--th-font-body);
}
.osp-cap { margin-top: .6rem; font-size: .85rem; color: var(--th-mute); line-height: 1.5; }
.osp-tags { display: flex; flex-wrap: wrap; gap: .35rem; }
.osp-tag { font-size: .78rem; padding: .12rem .55rem; border-radius: 999px; border: 1px solid; white-space: nowrap; }
.osp-tag--ov { color: var(--osp-ov); background: var(--osp-ov-soft); border-color: color-mix(in oklab, var(--osp-ov) 35%, transparent); }
.osp-tag--sa { color: var(--osp-sa); background: var(--osp-sa-soft); border-color: color-mix(in oklab, var(--osp-sa) 35%, transparent); }
.osp-tag--agent, .osp-tag--channels, .osp-tag--runtime { color: var(--th-ink); }
.osp-pill {
  font: inherit; font-size: .82rem; padding: .3rem .75rem; border-radius: 999px; cursor: pointer;
  border: 1px solid var(--osp-line); background: var(--th-bg); color: var(--th-ink);
}
.osp-pill.is-on { background: var(--th-ink); color: var(--th-bg); border-color: var(--th-ink); }
.osp-pill:disabled { opacity: .4; cursor: default; }
.osp-pill:focus-visible, .osp-seg button:focus-visible, .osp-e__steps button:focus-visible { outline: 2px solid var(--th-accent); outline-offset: 2px; }

/* architecture */
.osp-a { border: 1px solid var(--osp-line); border-radius: 14px; padding: 1rem; background: var(--th-bg-2); }
.osp-a__pills { display: flex; flex-wrap: wrap; gap: .4rem; margin-bottom: .75rem; }
.osp-a__svg { width: 100%; height: auto; display: block; }
.osp-a__svg.tall { display: none; max-width: 420px; margin: 0 auto; }
@media (max-width: 640px) { .osp-a__svg.wide { display: none; } .osp-a__svg.tall { display: block; } .osp-a { padding: .75rem; } }
.osp-a__t { font-family: var(--th-font-body); font-size: 13px; fill: var(--th-ink); }
.osp-a__t--strong { font-weight: 600; }
.osp-a__t--mute { fill: var(--th-mute); font-size: 12px; }
.osp-a__t--sa { font-weight: 700; fill: var(--osp-sa); letter-spacing: .04em; }
.osp-a__t--raw { fill: var(--osp-ov); font-size: 12px; }
.osp-a__part { cursor: pointer; transition: opacity .2s; outline: none; }
.osp-a__part.is-dim { opacity: .32; }
.osp-a__part:focus-visible rect, .osp-a__part:focus-visible path { stroke-width: 3; }
.osp-a__box { fill: var(--th-bg); stroke: var(--osp-line); stroke-width: 1.5; transition: stroke .2s, fill .2s; }
.osp-a__box--runtime { stroke-dasharray: 4 3; }
.osp-a__box--agent { fill: color-mix(in oklab, var(--th-ink) 6%, var(--th-bg)); }
.osp-a__box--sa { fill: var(--osp-sa-soft); stroke: var(--osp-sa); }
.osp-a__chip { fill: var(--th-bg); stroke: var(--osp-line); }
.osp-a__cyl { fill: var(--osp-ov-soft); stroke: var(--osp-ov); stroke-width: 1.5; }
.osp-a__cyl-top { fill: color-mix(in oklab, var(--osp-ov) 22%, var(--th-bg)); }
.osp-a__part.is-on .osp-a__box, .osp-a__part.is-on .osp-a__chip { stroke: var(--th-ink); stroke-width: 2.2; }
.osp-a__part.is-on .osp-a__box--sa { stroke: var(--osp-sa); stroke-width: 3; }
.osp-a__part.is-on .osp-a__cyl { stroke-width: 3; }
.osp-a__raw path { fill: none; stroke: var(--osp-ov); stroke-width: 2.5; stroke-dasharray: 7 5; }
.osp-a__sum path { fill: none; stroke: var(--osp-sa); stroke-width: 1.6; }
.osp-a__own path { fill: none; stroke: var(--osp-ov); stroke-width: 1.2; opacity: .6; }
.osp-a__raw, .osp-a__sum, .osp-a__own { transition: opacity .2s; }
.osp-a__raw.is-dim, .osp-a__sum.is-dim, .osp-a__own.is-dim { opacity: .18; }
.osp-a__arrowhead { fill: var(--osp-sa); }
.osp-a__legend { display: flex; flex-wrap: wrap; gap: 1rem; font-size: .8rem; color: var(--th-mute); margin-top: .5rem; }
.osp-a__legend span { display: inline-flex; align-items: center; gap: .4rem; }
.osp-line { display: inline-block; width: 28px; height: 0; border-top: 2.5px dashed var(--osp-ov); }
.osp-line--sum { border-top: 1.6px solid var(--osp-sa); }
.osp-a__panel { margin-top: .75rem; padding: .75rem .9rem; border-radius: 10px; background: var(--th-bg); border: 1px solid var(--osp-line); min-height: 6.2rem; }
.osp-a__panel-title { font-weight: 700; margin-bottom: .25rem; }
.osp-a__panel-role { font-size: .92rem; line-height: 1.55; margin-bottom: .45rem; }

/* matrix */
.osp-m__grid { display: grid; grid-template-columns: minmax(5.5rem, .7fr) 1fr 1fr; border: 1px solid var(--osp-line); border-radius: 12px; overflow: hidden; font-size: .9rem; line-height: 1.5; }
.osp-m__grid > div { padding: .65rem .8rem; border-top: 1px solid var(--osp-line); }
.osp-m__head { border-top: 0 !important; font-weight: 700; }
.osp-m__head--ov { color: var(--osp-ov); background: var(--osp-ov-soft); }
.osp-m__head--sa { color: var(--osp-sa); background: var(--osp-sa-soft); }
.osp-m__label { color: var(--th-mute); font-size: .82rem; }
.osp-m__cell--ov { background: color-mix(in oklab, var(--osp-ov-soft) 45%, var(--th-bg)); }
.osp-m__cell--sa { background: color-mix(in oklab, var(--osp-sa-soft) 45%, var(--th-bg)); }
@media (max-width: 640px) {
  .osp-m__grid { grid-template-columns: 1fr 1fr; font-size: .85rem; }
  .osp-m__corner { display: none; }
  .osp-m__label { grid-column: 1 / -1; background: var(--th-bg-2); padding: .35rem .7rem !important; font-weight: 600; }
  .osp-m__grid > div { padding: .55rem .65rem; }
}

/* lossy */
.osp-l__row { display: grid; grid-template-columns: 1fr 1.1fr 1fr; gap: .9rem; align-items: center; }
.osp-l__agent { font-weight: 700; text-align: center; padding: .4rem; border: 1px solid var(--osp-line); border-radius: 8px 8px 0 0; background: var(--th-bg-2); }
.osp-l__ov { border: 1.5px solid var(--osp-ov); border-top: 0; border-radius: 0 0 10px 10px; background: var(--osp-ov-soft); padding: .6rem; display: flex; flex-direction: column; gap: 5px; }
.osp-l__ov i { display: block; height: 5px; border-radius: 3px; background: color-mix(in oklab, var(--osp-ov) 45%, transparent); }
.osp-l__ov-label { font-size: .74rem; color: var(--osp-ov); margin-bottom: .2rem; font-weight: 600; }
.osp-l__mid { text-align: center; }
.osp-l__msg-label { font-size: .74rem; color: var(--osp-sa); font-weight: 600; margin-bottom: .3rem; }
.osp-l__msg { display: inline-block; text-align: left; font-size: .88rem; padding: .55rem .75rem; border-radius: 14px 14px 14px 4px; background: var(--osp-sa-soft); border: 1px solid color-mix(in oklab, var(--osp-sa) 40%, transparent); }
.osp-l__arrow { font-size: 1.3rem; color: var(--osp-sa); line-height: 1.2; }
.osp-l__ask { font-size: .76rem; color: var(--th-mute); }
@media (max-width: 640px) {
  .osp-l__row { grid-template-columns: 1fr 1fr; }
  .osp-l__mid { grid-column: 1 / -1; grid-row: 2; }
  .osp-l__arrow { transform: none; }
}

/* email flow */
.osp-e { border: 1px solid var(--osp-line); border-radius: 14px; padding: 1rem; background: var(--th-bg-2); }
.osp-e__track { display: grid; grid-template-columns: auto 1fr; gap: .8rem; align-items: center; margin-bottom: 1rem; }
.osp-e__fork { display: flex; flex-direction: column; gap: .7rem; border-left: 2px solid var(--osp-line); padding-left: .8rem; }
.osp-e__lane { display: flex; align-items: center; gap: .5rem; flex-wrap: nowrap; opacity: .35; transition: opacity .3s; }
.osp-e__lane.is-on { opacity: 1; }
.osp-e__wire { flex: 1 1 1.5rem; min-width: 1rem; height: 0; }
.osp-e__wire--raw { border-top: 2.5px dashed var(--osp-ov); }
.osp-e__wire--sum { border-top: 1.6px solid var(--osp-sa); }
.osp-e__node { font-size: .82rem; font-weight: 600; padding: .4rem .65rem; border-radius: 8px; border: 1.5px solid var(--osp-line); background: var(--th-bg); white-space: nowrap; transition: all .25s; }
.osp-e__node--ov { border-color: var(--osp-ov); color: var(--osp-ov); }
.osp-e__node--sa { border-color: var(--osp-sa); color: var(--osp-sa); }
.osp-e__node.is-current { box-shadow: 0 0 0 4px color-mix(in oklab, var(--th-accent) 22%, transparent); transform: translateY(-1px); }
.osp-e__node--ov.is-current { background: var(--osp-ov-soft); }
.osp-e__node--sa.is-current { background: var(--osp-sa-soft); }
.osp-e__back { font-size: .75rem; font-family: var(--th-font-mono); color: var(--osp-ov); opacity: 0; transition: opacity .3s; white-space: nowrap; }
.osp-e__back.is-on { opacity: 1; }
.osp-e__steps { list-style: none; margin: 0; padding: 0; display: grid; gap: .35rem; }
.osp-e__steps button { all: unset; line-height: 1.4; box-sizing: border-box; display: block; width: 100%; cursor: pointer; padding: .5rem .7rem; border-radius: 8px; border: 1px solid transparent; }
.osp-e__steps li.is-current button { background: var(--th-bg); border-color: var(--osp-line); }
.osp-e__steps li.is-done .osp-e__title { color: var(--th-mute); }
.osp-e__tag { display: inline-block; font-size: .72rem; color: var(--th-mute); min-width: 6.2rem; }
.osp-e__title { font-weight: 600; font-size: .92rem; }
.osp-e__body { display: block; margin-top: .25rem; font-size: .88rem; line-height: 1.5; }
.osp-e__ctl { display: flex; align-items: center; justify-content: flex-end; gap: .6rem; margin-top: .7rem; }
.osp-e__count { font-size: .8rem; color: var(--th-mute); }
@media (max-width: 640px) {
  .osp-e { padding: .75rem; }
  .osp-e__track { grid-template-columns: 1fr; justify-items: start; }
  .osp-e__fork { width: 100%; }
  .osp-e__fork { border-left: 0; border-top: 2px solid var(--osp-line); padding: .7rem 0 0; }
  .osp-e__tag { display: block; min-width: 0; }
  .osp-e__steps li:not(.is-current) .osp-e__title { font-size: .84rem; }
  .osp-e__steps button { padding: .35rem .6rem; }
}

/* inbox toggle */
.osp-i { border: 1px solid var(--osp-line); border-radius: 14px; padding: 1rem; }
.osp-i__top { display: flex; flex-wrap: wrap; gap: .6rem; align-items: center; margin-bottom: .9rem; }
.osp-seg { display: inline-flex; border: 1px solid var(--osp-line); border-radius: 10px; padding: 3px; background: var(--th-bg-2); flex-wrap: wrap; }
.osp-seg button { font: inherit; font-size: .82rem; border: 0; background: transparent; color: var(--th-ink); padding: .35rem .7rem; border-radius: 7px; cursor: pointer; }
.osp-seg button.is-on { background: var(--th-bg); box-shadow: 0 1px 3px color-mix(in oklab, var(--th-ink) 18%, transparent); font-weight: 600; }
.osp-badge { font-size: .74rem; font-weight: 700; padding: .2rem .55rem; border-radius: 6px; border: 1.5px dashed var(--osp-sa); color: var(--osp-sa); text-transform: uppercase; letter-spacing: .03em; }
.osp-i__cols { display: grid; grid-template-columns: 1fr auto 1fr; gap: .6rem; align-items: stretch; }
.osp-i__arrow { align-self: center; color: var(--th-mute); font-size: 1.2rem; }
.osp-i__col { border: 1px solid var(--osp-line); border-radius: 10px; padding: .6rem .7rem; background: var(--th-bg-2); min-width: 0; }
.osp-i__h { font-size: .75rem; color: var(--th-mute); margin-bottom: .45rem; font-weight: 600; }
.osp-i__list { list-style: none; margin: 0; padding: 0; display: grid; gap: .3rem; font-size: .82rem; line-height: 1.4; }
.osp-i__list li { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.osp-i__chat { font-size: .7rem; color: var(--th-mute); margin-right: .35rem; }
.osp-i__ctx--all { background: color-mix(in oklab, #b0413e 7%, var(--th-bg)); border-color: color-mix(in oklab, #b0413e 30%, transparent); }
.osp-i__ctx--inbox { background: var(--osp-sa-soft); border-color: color-mix(in oklab, var(--osp-sa) 40%, transparent); }
.osp-i__sum { font-size: .84rem; line-height: 1.45; }
.osp-i__sum-title { font-weight: 700; }
.osp-i__sum-unread { color: var(--th-mute); font-size: .78rem; margin-bottom: .4rem; }
.osp-i__sum-h { font-size: .72rem; text-transform: uppercase; letter-spacing: .04em; color: var(--th-mute); margin-top: .35rem; }
.osp-i__wait { font-weight: 600; color: var(--osp-sa); }
.osp-i__arch { margin-top: .5rem; font-size: .75rem; color: var(--osp-ov); border-top: 1px dashed var(--osp-ov); padding-top: .35rem; }
@media (max-width: 640px) {
  .osp-i { padding: .75rem; }
  .osp-i__cols { grid-template-columns: 1fr; }
  .osp-seg { display: grid; width: 100%; }
  .osp-seg button { text-align: left; }
  .osp-i__arrow { transform: rotate(90deg); justify-self: center; }
}

/* router */
.osp-r { border: 1px solid var(--osp-line); border-radius: 14px; padding: 1rem; background: var(--th-bg-2); }
.osp-r__flow { display: flex; flex-direction: column; align-items: center; gap: .35rem; }
.osp-r__node { font-size: .85rem; font-weight: 600; padding: .35rem .8rem; border-radius: 8px; border: 1.5px solid var(--osp-line); background: var(--th-bg); font-family: var(--th-font-mono); }
.osp-r__node--people { font-family: var(--th-font-body); border-radius: 999px; }
.osp-r__node--router { border-color: var(--osp-sa); color: var(--osp-sa); }
.osp-r__node.is-temp { border-style: dashed; }
.osp-r__wire { color: var(--th-mute); }
.osp-r__pipe { font-size: .75rem; color: var(--th-mute); padding: .15rem .6rem; border-left: 2px solid var(--osp-line); border-right: 2px solid var(--osp-line); }
.osp-r__workers { display: flex; flex-wrap: wrap; justify-content: center; gap: .45rem; }
.osp-r__notes { margin: .9rem 0 .7rem; padding-left: 1.1rem; font-size: .86rem; line-height: 1.55; }
.osp-r__escape { font-size: .86rem; line-height: 1.5; padding: .6rem .8rem; border-radius: 10px; border: 1.5px dashed var(--osp-ov); background: var(--osp-ov-soft); }

/* runtime */
.osp-rt { border: 1.5px dashed var(--osp-line); border-radius: 14px; padding: 1rem; }
.osp-rt__shared { text-align: center; font-size: .82rem; font-weight: 600; color: var(--osp-sa); padding: .4rem; border-radius: 8px; background: var(--osp-sa-soft); margin-bottom: .7rem; }
.osp-rt__row { display: grid; grid-template-columns: repeat(3, 1fr); gap: .6rem; }
.osp-rt__box { border: 1px dashed var(--osp-line); border-radius: 10px; padding: .55rem; background: var(--th-bg-2); text-align: center; min-width: 0; display: flex; flex-direction: column; }
.osp-rt__box .osp-rt__ov { margin-top: auto; }
.osp-rt__place { font-size: .74rem; color: var(--th-mute); }
.osp-rt__agent { font-weight: 700; font-size: .9rem; margin: .25rem 0 .4rem; }
.osp-rt__ov { font-size: .72rem; color: var(--osp-ov); background: var(--osp-ov-soft); border: 1px solid color-mix(in oklab, var(--osp-ov) 35%, transparent); border-radius: 6px; padding: .2rem .3rem; }
.osp-rt__boundary { margin-top: .8rem; font-size: .84rem; display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
.osp-rt__boundary .osp-tag { color: var(--th-ink); border-color: var(--osp-line); }

/* closing */
.osp-c { display: grid; grid-template-columns: 1fr 1fr; gap: .8rem; }
.osp-c__card { border-radius: 14px; padding: 1rem; border: 1.5px solid; }
.osp-c__card--ov { border-color: var(--osp-ov); background: var(--osp-ov-soft); }
.osp-c__card--sa { border-color: var(--osp-sa); background: var(--osp-sa-soft); }
.osp-c__q { font-size: 1.15rem; font-weight: 700; margin-bottom: .3rem; }
.osp-c__who { font-size: .85rem; color: var(--th-mute); margin-bottom: .55rem; }
@media (max-width: 520px) { .osp-c { grid-template-columns: 1fr; } }

@media (prefers-reduced-motion: reduce) { .osp-fig * { transition: none !important; } }
`;

export function FigureStyles() {
  return <style>{CSS}</style>;
}
