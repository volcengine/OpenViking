import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h } from 'react';

import { mount, settle } from './helpers/module-dom.mjs';

import { WikiDashboard } from '@openviking/react/components/wiki-dashboard';

import { getFileTypeIcon } from '@openviking/react/icons';

import { renderMarkup } from './helpers/csr-render.mjs';

const conflict = {
  id: 'policy',
  description: 'Approval policy differs',
  matchText: 'two approvals',
  reason: 'Two references disagree',
  severity: 'high',
  state: 'unfixed',
  beginTime: 100,
  fixTime: null,
  fixPlan: '',
  resolutionBasis: '',
  location: { status: 'missing' },
};

export {
  WikiDashboard,
  act,
  assert,
  conflict,
  getFileTypeIcon,
  h,
  mount,
  renderMarkup,
  settle,
  test,
};
