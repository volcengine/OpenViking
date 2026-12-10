import { matchCommandConsoleCommandInput } from './command-input.js';
import type {
  CommandConsoleCommandDefinition,
  CommandConsoleCommandGroup,
} from './command-catalog.js';

export interface CommandConsoleCommandSection {
  group: CommandConsoleCommandGroup;
  commands: readonly CommandConsoleCommandDefinition[];
}

enum CommandMatchRank {
  Exact,
  Prefix,
  Substring,
  Description,
  None,
}

/** 只匹配宿主目录，不包含内置业务命令或请求。 */
export function findCommandConsoleCommand(
  text: string,
  commands: readonly CommandConsoleCommandDefinition[],
) {
  return matchCommandConsoleCommandInput(text, commands)?.command;
}

export function filterCommandConsoleCommands(
  keyword: string,
  commands: readonly CommandConsoleCommandDefinition[],
  additionalNames: (
    command: CommandConsoleCommandDefinition,
  ) => readonly string[] = () => [],
) {
  const normalized = keyword.trim().toLowerCase();
  const seen = new Set<string>();
  return commands
    .map((command, index) => ({
      command,
      index,
      rank: getCommandMatchRank(command, normalized, additionalNames(command)),
    }))
    .filter((match) => match.rank !== CommandMatchRank.None)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .filter(({ command }) => {
      const name = command.name.trim().toLowerCase();
      if (seen.has(name)) {
        return false;
      }
      seen.add(name);
      return true;
    })
    .map(({ command }) => command);
}

function getCommandMatchRank(
  command: CommandConsoleCommandDefinition,
  keyword: string,
  additionalNames: readonly string[],
) {
  if (!keyword) {
    return CommandMatchRank.Exact;
  }
  const names = [
    command.name,
    ...(command.aliases ?? []),
    ...additionalNames,
  ].map((name) => name.toLowerCase());
  if (names.some((name) => name === keyword)) {
    return CommandMatchRank.Exact;
  }
  if (names.some((name) => name.startsWith(keyword))) {
    return CommandMatchRank.Prefix;
  }
  if (names.some((name) => name.includes(keyword))) {
    return CommandMatchRank.Substring;
  }
  if (
    (command.summary ?? command.description).toLowerCase().includes(keyword)
  ) {
    return CommandMatchRank.Description;
  }
  return CommandMatchRank.None;
}

/** 保留宿主分组顺序，未声明的分组按首次出现顺序追加。 */
export function groupCommandConsoleCommands(
  commands: readonly CommandConsoleCommandDefinition[],
  groups: readonly CommandConsoleCommandGroup[] = [],
  rankGroups = false,
): readonly CommandConsoleCommandSection[] {
  const known = new Map(groups.map((group) => [group.key, group]));
  for (const command of commands) {
    const key = command.group ?? '';
    if (!known.has(key)) {
      known.set(key, { key, label: key });
    }
  }
  if (rankGroups) {
    const sections: {
      group: CommandConsoleCommandGroup;
      commands: CommandConsoleCommandDefinition[];
    }[] = [];
    for (const command of commands) {
      const key = command.group ?? '';
      const previous = sections.at(-1);
      if (previous?.group.key === key) {
        previous.commands.push(command);
      } else {
        const group = known.get(key);
        if (group) {
          sections.push({ group, commands: [command] });
        }
      }
    }
    return sections;
  }
  return [...known.values()]
    .map((group) => ({
      group,
      commands: commands.filter(
        (command) => (command.group ?? '') === group.key,
      ),
    }))
    .filter((section) => section.commands.length > 0);
}
