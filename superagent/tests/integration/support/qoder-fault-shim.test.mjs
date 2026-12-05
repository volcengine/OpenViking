import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('fault shim arms the real proxy before forwarding user input and never manufactures a result', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-fault-shim-'));
  const shim = path.join(dir, 'shim.mjs');
  fs.copyFileSync(fileURLToPath(new URL('./qoder-fault-shim.mjs', import.meta.url)), shim);
  const fake = path.join(dir, 'fake-cli.mjs');
  const received = path.join(dir, 'received.ndjson');
  const fakeSource = `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
let armed = false;
readline.createInterface({input:process.stdin}).on('line', line => {
  const frame=JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(received)}, line+'\\n');
  if(frame.request?.type==='daemon.setproxy') {
    setTimeout(()=>{armed=true;process.stdout.write(JSON.stringify({type:'control_response',response:{request_id:frame.request_id,subtype:'success',response:{}}})+'\\n')},20);
  } else if(frame.type==='user') {
    process.stdout.write(JSON.stringify({type:'result',subtype:armed?'success':'error',result:'REAL-CLI-RESULT'})+'\\n');
    setTimeout(()=>process.exit(0),10);
  }
});
`;
  fs.writeFileSync(fake, fakeSource, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'fault.json'), JSON.stringify({ bin: fake,
    proxy: 'http://127.0.0.1:12345', ledger: path.join(dir, 'proxy.ndjson') }));
  const child = spawn(process.execPath, [shim, '--sdk'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    const exited = once(child, 'close');
    child.stdin.write(JSON.stringify({ type:'control_request', request:{type:'daemon.open_session',worker_args:[]} })+'\n');
    child.stdin.write(JSON.stringify({ type:'user',uuid:'input-1' })+'\n');
    const [code] = await exited;
    assert.equal(code, 0, stderr);
    assert.deepEqual(stdout.trim().split('\n').map(JSON.parse), [{ type:'result',subtype:'success',result:'REAL-CLI-RESULT' }]);
    const frames = fs.readFileSync(received,'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(frames.map(f=>f.request?.type||f.type), ['daemon.open_session','daemon.setproxy','user']);
    assert.deepEqual(frames[0].request.worker_args, ['--max-model-request-retries','0']);
    assert.equal(frames[1].request.proxy, 'http://127.0.0.1:12345');
    assert.equal(frames[2].uuid, 'input-1');
  } finally {
    clearTimeout(timeout);
    child.kill('SIGKILL');
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
