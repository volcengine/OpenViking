import { useState } from 'react';
import { CommandConsole } from '@openviking/react';
import '@openviking/react/components/command-console/style.css';
export default function CommandConsoleLocal() {
  const [last, setLast] = useState('');
  return (
    <>
      <CommandConsole records={[]} onSubmit={setLast} />
      <output>{last}</output>
    </>
  );
}
