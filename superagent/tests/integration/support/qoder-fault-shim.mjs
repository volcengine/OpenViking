#!/usr/bin/env node
// A transparent CLI transport shim: use Qoder's real daemon proxy control,
// then let the real CLI observe a network outage. Never synthesize a result.
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
const config = JSON.parse(fs.readFileSync(new URL('./fault.json', import.meta.url), 'utf8'));
const child = spawn(config.bin, process.argv.slice(2), { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
const requestId = 'sa-it-set-model-proxy';
let armed = false;
let waiting = false;
const queue = [];
const record = item => fs.appendFileSync(config.ledger, JSON.stringify({ at: Date.now(), ...item }) + '\n');
const send = line => child.stdin.write(line + '\n');
child.on('error', error => { console.error(error.message); process.exitCode = 2; });
child.on('exit', (code, signal) => {
  process.stdin.destroy();
  process.exitCode = code ?? 1;
  record({ event: 'exit', code, signal });
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
readline.createInterface({ input: process.stdin }).on('line', line => {
  let frame;
  try { frame = JSON.parse(line); } catch { send(line); return; }
  if (frame.type === 'control_request' && frame.request?.type === 'daemon.open_session') {
    frame.request.worker_args.push('--max-model-request-retries', '0');
    line = JSON.stringify(frame);
  }
  if (frame.type === 'user' && !armed) {
    queue.push(line);
    if (!waiting) {
      waiting = true;
      record({ event: 'proxy_requested' });
      send(JSON.stringify({ type: 'control_request', request_id: requestId,
        request: { type: 'daemon.setproxy', proxy: config.proxy, no_proxy: '127.0.0.1,localhost,::1' } }));
    }
  } else send(line);
}).on('close', () => { if (!waiting) child.stdin.end(); });
readline.createInterface({ input: child.stdout }).on('line', line => {
  let frame;
  try { frame = JSON.parse(line); } catch { process.stdout.write(line + '\n'); return; }
  if (frame.type === 'control_response' && frame.response?.request_id === requestId) {
    record({ event: 'proxy_response', subtype: frame.response.subtype,
      error: frame.response.subtype === 'error' ? frame.response.error : undefined });
    if (frame.response.subtype === 'error') { child.kill('SIGTERM'); return; }
    armed = true;
    waiting = false;
    for (const pending of queue.splice(0)) send(pending);
  } else process.stdout.write(line + '\n');
});
