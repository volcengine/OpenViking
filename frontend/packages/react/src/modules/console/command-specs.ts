import type { ConsoleCommandOptions } from './types.js';
import type { getBuiltInLabels } from './built-in-labels.js';
import { OV_PATH_BUILDERS, OV_PATHS } from '../../client/paths.js';
import type { OvRequestSpec } from '../../client/types.js';
import type {
  CommandConsoleCommandDefinition,
  CommandConsoleSkeletonKind,
} from '../../components/command-console/index.js';
import { CORE_COMMAND_SPECS } from './core-command-specs.js';
import { FILESYSTEM_COMMAND_SPECS } from './filesystem-command-specs.js';
import { PRIVACY_COMMAND_SPECS } from './privacy-command-specs.js';
import { SEARCH_COMMAND_SPECS } from './search-command-specs.js';
import { SESSION_COMMAND_SPECS } from './session-command-specs.js';
import { TRANSFER_COMMAND_SPECS } from './transfer-command-specs.js';
import type { CommandExecution } from './command-files.js';
import type { Argument, ArgumentValues } from './command-parser.js';

export interface CommandSpec {
  name: keyof ReturnType<typeof getBuiltInLabels>['commands'];
  aliases?: readonly string[];
  admin?: boolean;
  positional?: readonly Argument[];
  flags?: readonly Argument[];
  /** Parameter help may prefer the current workflow over legacy signatures. */
  preferredPositional?: readonly Argument[];
  preferredFlags?: readonly Argument[];
  skeleton?: CommandConsoleSkeletonKind;
  request?: (values: ArgumentValues) => OvRequestSpec;
  execute?: (
    values: ArgumentValues,
    request: CommandExecution['request'],
    execution: CommandExecution,
  ) => Promise<unknown>;
}

const taskId: Argument = { name: 'task-id', valueKey: 'id' };

/** One catalogue drives validation, execution, completion and help. */
export const COMMAND_SPECS: readonly CommandSpec[] = [
  { name: 'help' },
  { name: 'clear' },
  ...CORE_COMMAND_SPECS,
  {
    name: 'health',

    skeleton: 'status',
    request: () => ({ method: 'GET', path: OV_PATHS.health }),
  },
  {
    name: 'status',

    skeleton: 'status',
    request: () => ({ method: 'GET', path: OV_PATHS.systemStatus }),
  },
  ...FILESYSTEM_COMMAND_SPECS,
  ...SEARCH_COMMAND_SPECS,
  ...PRIVACY_COMMAND_SPECS,
  ...SESSION_COMMAND_SPECS,
  ...TRANSFER_COMMAND_SPECS,
  {
    name: 'task list',
    flags: [
      {
        name: 'task-type',
        valueKey: 'taskType',
        aliases: ['--task_type'],
        placeholder: 'type',
      },
      { name: 'status', placeholder: 'status', descriptionKey: 'task-status' },
      {
        name: 'resource-id',
        valueKey: 'resourceId',
        aliases: ['--resource_id'],
        hidden: true,
      },
      { name: 'limit', kind: 'integer', min: 1, max: 200, hidden: true },
    ],
    skeleton: 'status',
    request: ({ taskType, status, resourceId, limit }) => ({
      method: 'GET',
      path: OV_PATHS.tasks,
      query: {
        task_type: taskType as string | undefined,
        status: status as string | undefined,
        resource_id: resourceId as string | undefined,
        limit: limit as number | undefined,
      },
    }),
  },
  {
    name: 'task status',

    positional: [taskId],
    skeleton: 'status',
    request: ({ id }) => ({
      method: 'GET',
      path: OV_PATH_BUILDERS.task(id as string),
    }),
  },
  {
    name: 'task cancel',

    positional: [taskId],
    skeleton: 'write',
    request: ({ id }) => ({
      method: 'POST',
      path: OV_PATH_BUILDERS.taskCancel(id as string),
    }),
  },
];

const nativeNames = new Set<string>(COMMAND_SPECS.map((spec) => spec.name));
const nativeAliases = new Set(
  COMMAND_SPECS.flatMap((spec) => spec.aliases ?? []),
);

function commandKey(label: string) {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

// Reserve host names before aliases, including commands hidden by the host.
// A built-in command always handles its own arguments.
export function hostCommandCatalog(options?: ConsoleCommandOptions) {
  const reserved = new Set<string>();
  function claim(label: string) {
    const key = commandKey(label);
    if (!key || reserved.has(key)) return false;
    const words = key.split(' ');
    for (let i = 1; i <= words.length; i++) {
      if (nativeNames.has(words.slice(0, i).join(' '))) return false;
    }
    reserved.add(key);
    return true;
  }

  const hosts = (options?.hostCommands ?? []).filter((host) =>
    claim(host.name),
  );
  const commands = hosts.map((host) => {
    const input = host.inputText?.trim().replace(/^ov[ \t]+/i, '');
    const aliases = [...(host.aliases ?? []), ...(input ? [input] : [])].filter(
      claim,
    );
    const labels = [host.name, ...aliases];
    const ownsInput =
      input && labels.some((label) => commandKey(label) === commandKey(input));
    const overlaps = labels.some((label) =>
      nativeAliases.has(commandKey(label).split(' ')[0]),
    );
    // A bare completion like "archive" still accepts "ov delete -r".
    let inputText = ownsInput ? host.inputText : undefined;
    if (!inputText && overlaps) inputText = `ov ${host.name}`;
    return {
      ...host,
      aliases,
      inputText,
      inputAliases: labels
        .map((label) => `ov ${label}`)
        .filter((label) => label !== inputText),
    };
  });
  return { commands, reserved };
}

// A space after "/delete" may start the host command "delete -r". Keep that
// alias matchable for URI links and examples without completing it to "rm".
export function preserveSharedPrefixes(
  commands: readonly CommandConsoleCommandDefinition[],
  reserved: ReadonlySet<string>,
): readonly CommandConsoleCommandDefinition[] {
  const prefixes = new Set<string>();
  for (const label of reserved) {
    const words = label.split(' ');
    while (words.length > 1) {
      words.pop();
      prefixes.add(words.join(' '));
    }
  }
  if (!prefixes.size) return commands;
  const shared = (label: string) => prefixes.has(commandKey(label));
  return commands.flatMap((command) => {
    const aliases = command.aliases ?? [];
    const separate = shared(command.name) ? aliases : aliases.filter(shared);
    if (!separate.length) return [command];
    const input = command.inputText?.trim().replace(/^ov[ \t]+/i, '');
    return [
      {
        ...command,
        inputText:
          input && (shared(input) || shared(command.name))
            ? `ov ${command.name}`
            : command.inputText,
        aliases: aliases.filter((label) => !separate.includes(label)),
        inputAliases: command.inputAliases?.filter(
          (label) => !separate.includes(label.replace(/^ov /i, '')),
        ),
      },
      ...separate.map((alias) => ({
        ...command,
        name: alias,
        inputText: `ov ${alias}`,
        aliases: [],
        inputAliases: [],
        hiddenFromSuggestions: true,
      })),
    ];
  });
}
