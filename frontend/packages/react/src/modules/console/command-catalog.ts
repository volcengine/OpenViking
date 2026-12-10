import type { CommandConsoleQuickCommand } from '../../components/command-console/index.js';
import type { Locale } from '../../shared/locale.js';
import { resolveConsoleLocale } from './labels.js';
export {
  consoleCommandGroups,
  consoleCommands,
  createCommandHelp,
} from './command-help.js';

const DEFAULT_QUICK_COMMAND_NAMES = [
  'add-resource',
  'add-skill',
  'add-memory',
  'find',
  'compile create',
] as const;

export function consoleQuickCommands(
  _locale: Locale,
): readonly CommandConsoleQuickCommand[] {
  const guides = resolveConsoleLocale().commandGuides;
  return DEFAULT_QUICK_COMMAND_NAMES.map((name) => ({
    name,
    value: guides[name].examples[0],
  }));
}
