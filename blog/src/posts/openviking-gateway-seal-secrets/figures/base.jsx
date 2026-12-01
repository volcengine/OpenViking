import React from 'react';

/* Shared pieces for the seal-secrets figures.
 *
 * Every figure is a <Fig> card. Colors come from the --ovs-* tokens below,
 * which are derived from the theme's --th-* tokens, so the figures follow
 * kami (light) and washi (dark) without branching on the theme.
 *
 * Two colors carry meaning in all figures:
 *   raw (warn, red)  = the real secret value
 *   ref (tip, green) = an {{ov_privacy:…}} reference
 *
 * Class names are prefixed `ovs-`. Each figure file exports its own CSS
 * string; styles.jsx joins them into one <style> rendered once per page.
 *
 * Figures that change layout with their own width use container queries.
 * Each also emits the same narrow rules under `@supports not (container-type:
 * inline-size)` with a viewport media query, so a browser without container
 * queries still gets the stacked layout on small screens.
 */

export const BASE_CSS = `
.ovs {
  --ovs-bg: var(--th-bg);
  --ovs-bg-2: var(--th-bg-2);
  --ovs-ink: var(--th-ink);
  /* mute and raw are pulled toward ink so small text stays at 4.5:1 or more on
     bg and bg-2 in kami; washi already clears it. */
  --ovs-mute: color-mix(in oklab, var(--th-mute) 74%, var(--th-ink));
  --ovs-line: var(--th-line);
  --ovs-accent: var(--th-accent);
  --ovs-on-accent: var(--th-bg);
  --ovs-raw: color-mix(in oklab, var(--th-warn) 80%, var(--th-ink));
  --ovs-raw-soft: color-mix(in oklab, var(--th-warn) 17%, var(--th-bg));
  --ovs-raw-line: color-mix(in oklab, var(--th-warn) 40%, transparent);
  --ovs-ref: color-mix(in oklab, var(--th-tip) 72%, var(--th-ink));
  --ovs-ref-soft: color-mix(in oklab, var(--th-tip) 19%, var(--th-bg));
  --ovs-ref-line: color-mix(in oklab, var(--th-tip) 45%, transparent);
  --ovs-code-bg: color-mix(in oklab, var(--th-bg) 55%, var(--th-bg-2));
  margin: 32px 0;
  color: var(--ovs-ink);
  font-family: var(--th-font-body);
  font-size: 15px;
  line-height: 1.6;
  text-align: left;
  /* The zh article sets line-break: loose on <body>, which lets a line start
     with a full-width colon or semicolon (e.g. right before a chip). */
  line-break: normal;
}
.ovs *, .ovs *::before, .ovs *::after { box-sizing: border-box; }
.ovs :where(div, span, p, ol, ul, li, figcaption) { margin: 0; padding: 0; }
.ovs-card { width: 100%; max-width: 100%; background: var(--ovs-bg); border: 1px solid var(--ovs-line); border-radius: calc(var(--th-radius) + 2px); overflow: hidden; }
.ovs-eyebrow { font-family: var(--th-font-mono); font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--ovs-mute); }
.ovs-mono { font-family: var(--th-font-mono); }
.ovs-foot { padding: 10px 20px 12px; border-top: 1px solid var(--ovs-line); font-size: 12px; line-height: 1.6; color: var(--ovs-mute); background: var(--ovs-bg); }
.ovs-chip { font-family: var(--th-font-mono); font-size: 0.9em; padding: 1px 6px 2px; border-radius: 3px; border: 1px solid; overflow-wrap: anywhere; box-decoration-break: clone; -webkit-box-decoration-break: clone; }
.ovs-chip--raw { color: var(--ovs-raw); background: var(--ovs-raw-soft); border-color: var(--ovs-raw-line); }
.ovs-chip--ref { color: var(--ovs-ref); background: var(--ovs-ref-soft); border-color: var(--ovs-ref-line); }
.ovs-chip__seg { white-space: nowrap; }
.ovs-seam { position: relative; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px; padding: 6px 20px; min-height: 34px; background: var(--ovs-bg); }
.ovs-seam::before { content: ''; position: absolute; left: 0; right: 0; top: 50%; border-top: 1px dashed var(--ovs-mute); opacity: 0.7; }
.ovs-seam__tag { position: relative; display: inline-flex; align-items: center; gap: 8px; padding: 3px 12px 4px; background: var(--ovs-accent); color: var(--ovs-on-accent); border-radius: 999px; font-size: 12px; letter-spacing: 0.02em; max-width: 100%; }
.ovs-seam__tag svg { width: 12px; height: 12px; flex: none; }
.ovs-seam__note { position: relative; background: var(--ovs-bg); padding: 0 8px; font-size: 12px; color: var(--ovs-mute); }
`;

/* The token fixed for the whole post: a random fake, first 8 characters only. */
export const RAW_TOKEN = 'ghp_JY0g…';
export const REF_AUTO = '{{ov_privacy:alice:viking://~/privacy/auto/github-6t8f24#/values/token}}';
export const REF_CRED = '{{ov_privacy:alice:viking://~/privacy/credential/github#/values/token}}';

/** Card wrapper. `label` is the accessible description, `foot` the small note under the figure. */
export function Fig({ label, foot, className = '', children }) {
  return (
    <figure className={`ovs ovs-card ${className}`} role="group" aria-label={label}>
      {children}
      {foot ? <figcaption className="ovs-foot">{foot}</figcaption> : null}
    </figure>
  );
}

/** kind="raw" for the real value, kind="ref" for a reference. */
export function Chip({ kind = 'ref', children }) {
  return <span className={`ovs-chip ovs-chip--${kind}`}>{children}</span>;
}

/** A full reference chip that wraps only at clean points: before `viking://`
 * and after a slash, never inside a word such as `github-6t8f24`. */
export function RefChip({ value }) {
  const parts = value.split(/(?=viking:\/\/)|(?<=\/)(?=[^/])/);
  return (
    <Chip kind="ref">
      {parts.map((p, i) => (
        <React.Fragment key={i}>{i ? <wbr /> : null}<span className="ovs-chip__seg">{p}</span></React.Fragment>
      ))}
    </Chip>
  );
}

export function ArrowDown() {
  return (
    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 1.5v9M2.5 7l3.5 3.5L9.5 7" />
    </svg>
  );
}

/** The dashed line where a message crosses the gateway. */
export function Seam({ tag, note }) {
  return (
    <div className="ovs-seam">
      <span className="ovs-seam__tag"><ArrowDown />{tag}</span>
      {note ? <span className="ovs-seam__note">{note}</span> : null}
    </div>
  );
}
