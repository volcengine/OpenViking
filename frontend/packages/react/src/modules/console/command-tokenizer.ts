import { ConsoleCommandError } from './command-messages.js';

export interface CommandToken {
  value: string;
  literal: boolean;
  /** Number of characters before the first quote or escape in a short option. */
  shortPrefix?: number;
  /** Source index of each decoded character, used only for argument links. */
  positions?: number[];
  start: number;
  end: number;
}

/** Parses arguments as data; never invokes a shell. */
export function tokenizeArguments(
  input: string,
  trackPositions = false,
): CommandToken[] {
  const tokens: CommandToken[] = [];
  let value = '';
  let quote = '';
  let escaped = false;
  let literal = false;
  let shortPrefix: number | undefined;
  let start = -1;
  let positions = trackPositions ? ([] as number[]) : undefined;
  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (!escaped && !quote && /\s/.test(character)) {
      if (start !== -1)
        tokens.push({
          value,
          literal,
          shortPrefix,
          positions,
          start,
          end: index,
        });
      value = '';
      if (positions) positions = [];
      start = -1;
      literal = false;
      shortPrefix = undefined;
      continue;
    }
    if (start === -1) start = index;
    if (
      !quote &&
      !literal &&
      !escaped &&
      (character === '"' || character === "'" || character === '\\') &&
      /^-[a-z]/i.test(value)
    ) {
      shortPrefix ??= value.length;
    }
    const before = value.length;
    if (escaped) {
      // Double quotes preserve backslashes before ordinary characters, such as \d.
      if (quote === '"' && !/["\\$`\n]/.test(character)) value += '\\';
      value += character;
      escaped = false;
    } else if (character === '\\' && quote !== "'") {
      escaped = true;
      literal ||= !/^--?[\w-]+=/.test(value);
    } else if (quote) {
      if (character === quote) quote = '';
      else value += character;
    } else if (character === '"' || character === "'") {
      quote = character;
      literal ||= !/^--?[\w-]+=/.test(value);
    } else {
      if (character === '<' && (value === '' || /^--[\w-]+=$/.test(value))) {
        const placeholder = input
          .slice(index)
          .match(/^<[a-z][a-z0-9-]*>(?=\s|$)/i)?.[0];
        if (placeholder) {
          throw new ConsoleCommandError('templatePlaceholder', placeholder);
        }
      }
      if ('|;&<>`$'.includes(character))
        throw new ConsoleCommandError('shellSyntax');
      value += character;
    }
    if (positions && value.length > before) {
      if (value.length - before === 2) positions.push(index - 1);
      positions.push(index);
    }
  }
  if (quote || escaped) throw new ConsoleCommandError('unclosedQuote');
  if (start !== -1)
    tokens.push({
      value,
      literal,
      shortPrefix,
      positions,
      start,
      end: input.length,
    });
  return tokens;
}

export function tokenize(input: string): CommandToken[] {
  const tokens = tokenizeArguments(input.trim());
  if (tokens[0]?.value === 'ov') tokens.shift();
  if (tokens[0]?.value.startsWith('/'))
    tokens[0].value = tokens[0].value.slice(1);
  return tokens;
}
