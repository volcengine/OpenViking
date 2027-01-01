import type { DirState } from './types.js';

const empty: Record<string, DirState> = {};
export const emptyDirectoryRef = { current: empty };
export const getEmptyDirectorySnapshot = () => empty;
export const subscribeEmpty = () => () => {};
