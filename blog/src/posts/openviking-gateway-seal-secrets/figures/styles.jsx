import React from 'react';
import { BASE_CSS } from './base.jsx';
import { SEAL_PAIR_CSS } from './seal-pair.jsx';
import { LEAK_COUNT_CSS } from './leak-count.jsx';
import { SEAL_JOURNEY_CSS } from './seal-journey.jsx';
import { RENAME_FLOW_CSS } from './rename-flow.jsx';

/* The settings table has four columns. Without a minimum width the last one is
 * squeezed to a character or two per line on a phone; with it, the shell's
 * table wrapper scrolls sideways instead. */
const TABLE_CSS = `
.ovs-table .b-table { min-width: 620px; }
.ovs-table .b-table th:nth-child(3), .ovs-table .b-table td:nth-child(3) { white-space: nowrap; }
.ovs-table .b-table td:first-child { min-width: 8em; }
`;

const CSS = [BASE_CSS, SEAL_PAIR_CSS, LEAK_COUNT_CSS, SEAL_JOURNEY_CSS, RENAME_FLOW_CSS, TABLE_CSS].join('\n');

/** Render once per page; every seal-secrets figure shares this stylesheet. */
export function SealFigureStyles() {
  return <style>{CSS}</style>;
}
