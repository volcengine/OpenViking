import {
  Console,
  type ConsoleChatService,
} from '@openviking/react/modules/console';
import '@openviking/react/modules/console/style.css';

let nextId = 0;
const service: ConsoleChatService = {
  createSession() {
    return Promise.resolve({ id: String(++nextId), title: 'Demo' });
  },
  async *stream({ text }, signal) {
    await Promise.resolve();
    signal.throwIfAborted();
    yield { type: 'complete', text };
  },
};
export default function ConsoleMinimal() {
  return (
    <div style={{ height: 800 }}>
      <Console modes={['conversation']} chatOptions={{ service }} />
    </div>
  );
}
