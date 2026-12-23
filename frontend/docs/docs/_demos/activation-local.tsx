import { useMemo, useState } from 'react';
import { getI18n } from '@openviking/react/i18n';
import {
  ConsoleActivationPanel,
  type ConsoleBotActivation,
} from '@openviking/react/modules/console';
import '@openviking/react/modules/console/activation-card/style.css';
export default function ActivationLocal() {
  const [ready, setReady] = useState(false);
  const zh = Boolean(getI18n().language?.startsWith('zh'));
  const activation = useMemo<ConsoleBotActivation>(() => {
    let enabled = false;
    return {
      isEligible() {
        return Promise.resolve(true);
      },
      getStatus() {
        return Promise.resolve(enabled ? 'ready' : 'not-started');
      },
      start() {
        enabled = true;
        return Promise.resolve();
      },
    };
  }, []);
  return ready ? (
    <output>{zh ? '已启用' : 'Ready'}</output>
  ) : (
    <ConsoleActivationPanel
      activation={activation}
      onReady={() => setReady(true)}
    />
  );
}
