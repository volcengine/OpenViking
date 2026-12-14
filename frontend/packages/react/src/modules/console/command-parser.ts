import { ConsoleCommandError } from './command-messages.js';
import { parseValue } from './command-values.js';

import { tokenize, type CommandToken } from './command-tokenizer.js';

export { tokenize } from './command-tokenizer.js';

export interface Argument {
  name: string;
  kind?:
    | 'uri'
    | 'uri-list'
    | 'uri-or-list'
    | 'integer'
    | 'integer-list'
    | 'number'
    | 'boolean'
    | 'boolean-or-json'
    | 'json-array'
    | 'json-object';
  placeholder?: string;
  descriptionKey?: string;
  optional?: boolean;
  rest?: boolean;
  required?: boolean;
  alias?: string;
  aliases?: readonly string[];
  hidden?: boolean;
  valueKey?: string;
  defaultValue?: string | number | boolean;
  helpDefault?: Argument['defaultValue'];
  choices?: readonly string[];
  pattern?: RegExp;
  normalize?: (value: string) => string;
  min?: number;
  max?: number;
}

export type ArgumentValue =
  string | number | boolean | unknown[] | Record<string, unknown>;

export type ArgumentValues = Record<string, ArgumentValue>;

function endsShortGroup(item: Argument, token: string, end: number) {
  return item.kind !== 'boolean' || end === token.length || token[end] === '=';
}

function isOption(token: CommandToken, flags: readonly Argument[]) {
  if (token.literal && token.shortPrefix !== undefined) {
    // Only the value may be quoted. A quoted flag must stay positional.
    for (let i = 1; i < token.shortPrefix; i++) {
      const item = findFlag(flags, '-' + token.value[i]);
      if (!item) return false;
      if (endsShortGroup(item, token.value, i + 1)) return true;
    }
  }
  return !token.literal && /^(?:--|-[A-Za-z])/.test(token.value);
}

function findFlag(flags: readonly Argument[], name: string) {
  return flags.find(
    (item) =>
      name === `--${item.name}` ||
      name === item.alias ||
      item.aliases?.includes(name),
  );
}

function flagValue(
  argument: Argument,
  inline: string | undefined,
  next: CommandToken | undefined,
  token: string,
  flags: readonly Argument[],
): [value: string, consumed: number] {
  if (argument.kind === 'boolean') {
    if (inline !== undefined)
      throw new ConsoleCommandError('unexpectedArgument', token + '=' + inline);
    return ['true', 0];
  }
  if (inline !== undefined) return [inline, 0];
  if (argument.kind === 'boolean-or-json') {
    if (next && /^(?:true|false)$/i.test(next.value)) return [next.value, 1];
    if (next?.value.trimStart().startsWith('{')) return [next.value, 1];
    return ['true', 0];
  }
  if (!next || isOption(next, flags))
    throw new ConsoleCommandError('missingValue', token);
  return [next.value, 1];
}

export function parseArguments(
  tokens: readonly CommandToken[],
  positional: readonly Argument[],
  flags: readonly Argument[] = [],
  onArgument?: (
    argument: Argument,
    value: string,
    start: number,
    end: number,
  ) => void,
) {
  const result: ArgumentValues = {};
  const rest: string[] = [];
  let index = 0;
  let options = true;
  for (let cursor = 0; cursor < tokens.length; cursor++) {
    const current = tokens[cursor];
    const token = current.value;
    if (options && !current.literal && token === '--') {
      options = false;
      continue;
    }
    const flag = options && isOption(current, flags);
    let offset = flag ? token.indexOf('=') : -1;
    let name = offset === -1 ? token : token.slice(0, offset);
    if (offset !== -1) offset++;
    if (flag && !token.startsWith('--')) {
      // Consume leading switches, then parse the final option like a standalone flag.
      for (let i = 1; i < token.length; i++) {
        name = '-' + token[i];
        const item = findFlag(flags, name);
        if (!item) throw new ConsoleCommandError('unexpectedArgument', token);
        const end = i + 1;
        if (endsShortGroup(item, token, end)) {
          // Quotes and escapes have already been removed, just as in argv.
          // A decoded trailing '=' is an explicit empty value, unlike -n"".
          offset = end < token.length ? end : -1;
          if (token[end] === '=') offset = end + 1;
          break;
        }
        const key = item.valueKey ?? item.name;
        result[key] = parseValue(item, 'true', result[key], name);
      }
    }
    const argument = flag ? findFlag(flags, name) : positional[index];
    if (!argument) throw new ConsoleCommandError('unexpectedArgument', token);
    if (!flag) {
      if (argument.rest) {
        rest.push(token);
        continue;
      }
      index++;
    }
    const key = argument.valueKey ?? argument.name;
    const [raw, consumed] = flag
      ? flagValue(
          argument,
          offset === -1 ? undefined : token.slice(offset),
          tokens[cursor + 1],
          name,
          flags,
        )
      : [token, 0];
    if (onArgument) {
      const valueToken = tokens[cursor + consumed];
      const start = Math.max(0, offset);
      const positions = valueToken.positions;
      onArgument(
        argument,
        raw,
        positions?.[start] ?? valueToken.start + start,
        positions?.length
          ? positions[positions.length - 1] + 1
          : valueToken.end,
      );
    }
    cursor += consumed;
    result[key] = parseValue(argument, raw, result[key], name);
  }
  const text = positional[index];
  if (text?.rest && rest.length)
    result[text.valueKey ?? text.name] = parseValue(
      text,
      rest.join(' '),
      undefined,
      text.name,
    );
  for (const argument of positional)
    applyDefault(argument, result, !argument.optional, argument.name);
  for (const flag of flags)
    applyDefault(flag, result, flag.required === true, `--${flag.name}`);
  return result;
}

function applyDefault(
  argument: Argument,
  result: ArgumentValues,
  required: boolean,
  name: string,
) {
  const key = argument.valueKey ?? argument.name;
  if (result[key] !== undefined) return;
  if (required) throw new ConsoleCommandError('missingArgument', name);
  if (argument.defaultValue !== undefined) result[key] = argument.defaultValue;
}

export function clearRequested(input: string) {
  try {
    const tokens = tokenize(input);
    if (tokens[0]?.value !== 'clear') return false;
    parseArguments(tokens.slice(1), []);
    return true;
  } catch {
    return false;
  }
}
