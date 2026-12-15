import { useState } from 'react';
import { VikingBotComposer } from '@openviking/react/components/viking-bot';
import '@openviking/react/components/viking-bot/style.css';
export default function ComposerLocal() {
  const [last, setLast] = useState('');
  return (
    <>
      <VikingBotComposer onSend={({ text }) => setLast(text)} />
      <output>{last}</output>
    </>
  );
}
