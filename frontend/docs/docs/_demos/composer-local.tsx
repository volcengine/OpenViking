import { useState } from 'react';
import {
  VikingBotComposer,
  VikingBotSessionActions,
} from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';
export default function ComposerLocal() {
  const [last, setLast] = useState('');
  const [session, setSession] = useState(0);
  return (
    <>
      <VikingBotSessionActions
        sessions={{
          onNew() {
            setLast('');
            setSession((n) => n + 1);
          },
        }}
      />
      <VikingBotComposer key={session} onSend={({ text }) => setLast(text)} />
      <output>{last}</output>
    </>
  );
}
