import type { CommandConsoleCommandDefinition } from './command-catalog.js';
import { parseCommandConsoleCommandInput } from './command-catalog.js';
import { filterCommandConsoleCommands } from './command-definitions.js';
import {
  commandInputVariants,
  getCommandConsoleCommandInputText,
  matchCommandConsoleCommandInput,
} from './command-input.js';

export interface CommandConsoleCommandQuery {
  keyword: string;
  scope: string | null;
  matches: readonly CommandConsoleCommandDefinition[];
  automatic: boolean;
  canOpenPalette: boolean;
  prefixTarget?: string;
  colorInput: boolean;
}
export interface CommandConsoleInlineCompletion {
  kind: 'prefix' | 'command';
  suffix: string;
  value: string;
}
const EMPTY_QUERY: CommandConsoleCommandQuery = {
  keyword: '',
  scope: null,
  matches: [],
  automatic: false,
  canOpenPalette: false,
  colorInput: false,
};
const normalize = (text: string) => text.replace(/[ \t]+/g, ' ');

/** 只根据宿主的完整输入前缀推导命名空间和候选；参数阶段不继续补命令。 */
export function getCommandConsoleCommandQuery(
  value: string,
  commands: readonly CommandConsoleCommandDefinition[],
): CommandConsoleCommandQuery {
  if (!commands.length || /[\r\n]/.test(value)) {
    return EMPTY_QUERY;
  }
  const slash = parseCommandConsoleCommandInput(value);
  const content = normalize(value.trimStart().slice(slash ? 1 : 0));
  if (!slash && !content) {
    return EMPTY_QUERY;
  }
  const boundary = content.lastIndexOf(' ') + 1;
  const head = content.slice(0, boundary);
  const keyword = content.slice(boundary);
  const suggested = commands.filter(
    (command) => !command.hiddenFromSuggestions,
  );
  const entries = suggested.flatMap((command) =>
    (slash
      ? [command.name, ...(command.aliases ?? [])]
      : commandInputVariants(command)
    ).map((text) => ({ command, text: normalize(text) })),
  );
  const definitions = (items: typeof entries) => [
    ...new Set(items.map((entry) => entry.command)),
  ];
  const matches = (items: typeof entries) =>
    filterCommandConsoleCommands(keyword, definitions(items), (command) =>
      items
        .filter((entry) => entry.command === command)
        .map((entry) => entry.text.slice(head.length)),
    );
  const scoped = entries.filter((entry) =>
    entry.text.toLowerCase().startsWith(head.toLowerCase()),
  );
  if (!scoped.length) {
    return EMPTY_QUERY;
  }
  const matching = scoped.filter((entry) =>
    entry.text.toLowerCase().startsWith(content.toLowerCase()),
  );
  // Command boundaries come from the longest match, including multiword slash names.
  const input = matchCommandConsoleCommandInput(value, commands);
  if (
    input &&
    (!slash || input.rest) &&
    !matching.some((entry) => entry.text.length > content.trimEnd().length)
  ) {
    return EMPTY_QUERY;
  }
  const base = {
    ...EMPTY_QUERY,
    keyword,
    scope: slash ? '/' : head.trimEnd(),
    automatic: Boolean(slash),
  };
  if (slash) {
    return {
      ...base,
      matches: !head
        ? filterCommandConsoleCommands(keyword, suggested)
        : matching.length
          ? matches(matching)
          : matches(scoped),
    };
  }
  if (!keyword) {
    return {
      ...base,
      matches: matches(matching),
      canOpenPalette: matching.length > 0,
      colorInput: matching.length > 0,
    };
  }
  const words = content.split(' ').length;
  if (
    matching.length &&
    matching.every((entry) => entry.text.split(' ').length > words)
  ) {
    const targets = [
      ...new Set(
        matching.map((entry) =>
          entry.text.split(' ').slice(0, words).join(' '),
        ),
      ),
    ];
    const target = targets.length === 1 ? targets[0] : undefined;
    return {
      ...base,
      matches: matches(matching),
      colorInput: true,
      prefixTarget: target,
      canOpenPalette: !target || target.toLowerCase() === content.toLowerCase(),
    };
  }
  return {
    ...base,
    matches: matching.length ? matches(matching) : matches(scoped),
    colorInput: matching.length > 0,
  };
}

/** 提示永远不写入 value；只有显式接受时才使用返回的完整值。 */
export function getCommandConsoleInlineCompletion(
  value: string,
  query: CommandConsoleCommandQuery,
  selected: CommandConsoleCommandDefinition | undefined,
  paletteOpen = false,
): CommandConsoleInlineCompletion | undefined {
  const leading = value.slice(0, value.length - value.trimStart().length);
  const content = normalize(value.trimStart());
  if (query.prefixTarget) {
    const suffix = query.prefixTarget.slice(content.length);
    return suffix
      ? { kind: 'prefix', suffix, value: `${leading}${query.prefixTarget}` }
      : undefined;
  }
  if (!selected || (!query.keyword && (!paletteOpen || query.scope === '/'))) {
    return undefined;
  }
  if (query.scope === '/') {
    const typed = content.slice(1);
    const name = [selected.name, ...(selected.aliases ?? [])]
      .map(normalize)
      .find((name) => name.toLowerCase().startsWith(typed.toLowerCase()));
    const suffix = name?.slice(typed.length);
    return suffix
      ? {
          kind: 'command',
          suffix,
          value: `${leading}${getCommandConsoleCommandInputText(selected)} `,
        }
      : undefined;
  }
  const text = getCommandConsoleCommandInputText(selected);
  const normalized = commandInputVariants(selected)
    .map(normalize)
    .find((candidate) =>
      candidate.toLowerCase().startsWith(content.toLowerCase()),
    );
  if (!normalized) {
    return undefined;
  }
  const suffix = normalized.slice(content.length);
  return suffix
    ? { kind: 'command', suffix, value: `${leading}${text} ` }
    : undefined;
}
