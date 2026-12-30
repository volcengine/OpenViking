import type { ConsoleMode } from './types.js';
export type ConsoleModeControl =
  | {
      mode: ConsoleMode;
      defaultMode?: never;
      onModeChange: (mode: ConsoleMode) => void;
    }
  | {
      mode?: never;
      defaultMode?: ConsoleMode;
      onModeChange?: (mode: ConsoleMode) => void;
    };
