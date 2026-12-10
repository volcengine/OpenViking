import { useOvSignal } from '../../client/provider.js';
import { useBotActivation } from './use-bot-activation.js';
import type { ConsoleMode, ConsoleProps } from './types.js';

export function useConsoleActivation(
  { chatOptions, scopeKey, requestOptions }: ConsoleProps,
  modes: readonly ConsoleMode[],
) {
  const inheritedSignal = useOvSignal();
  const activation = useBotActivation({
    activation: chatOptions?.activation,
    enabled: modes.includes('conversation'),
    scopeKey: chatOptions?.scopeKey ?? scopeKey,
    signal:
      (chatOptions?.requestOptions ?? requestOptions)?.signal ??
      inheritedSignal,
  });
  const { status } = activation.state;
  const chatReady = status === 'ready';
  const visibleModes =
    status === 'disabled'
      ? modes.filter((item) => item !== 'conversation')
      : modes;
  return { activation, chatReady, visibleModes };
}
