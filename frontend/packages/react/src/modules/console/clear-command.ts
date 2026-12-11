export function clearCommand(
  clear: () => void,
  fill: (command: string) => void,
) {
  clear();
  fill('');
}

export function commandHandlers(
  execute: (input: string) => Promise<unknown>,
  onOpenUri?: (target: string) => void,
) {
  return { onSubmit: (input: string) => void execute(input), onOpenUri };
}
