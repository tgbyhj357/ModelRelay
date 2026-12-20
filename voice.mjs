import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createInterface } from 'node:readline';

function launch() {
  const root = path.join(process.env.LOCALAPPDATA || '', 'ModelRelay', 'Voice');
  const python = path.join(root, 'Scripts', 'python.exe');
  if (process.platform !== 'win32' || !path.isAbsolute(root) || !existsSync(python)) return;
  return spawn(python, ['-I', '-u', fileURLToPath(new URL('./voice.py', import.meta.url))],
    { windowsHide: true, cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
}

export function voiceController(start = launch) {
  let active;
  const fail = (code, message) => { throw Object.assign(new Error(message), {code}); };
  return {
    handle(uri, body, res) {
      if (res.destroyed) return;
      const {id} = body;
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail(400, '语音会话无效。');
      if (uri === '/api/voice/stop') {
        if (active?.id !== id) fail(409, '录音已经结束。');
        if (!active.stopped) {
          active.stopped = true;
          active.child.stdin.end('stop\n');
        }
        res.writeHead(200, {'Content-Type':'application/json'});
        return res.end('{"ok":true}');
      }
      if (active) fail(409, '已有语音输入正在进行，请稍后再试。');
      const child = start();
      if (!child) fail(503, '未安装离线转写组件，请运行 Install-Voice.ps1。');
      active = {id, child, cancel: () => finish()};
      res.writeHead(200, {'Content-Type':'application/x-ndjson; charset=utf-8'});
      res.flushHeaders();
      const send = event => res.write(JSON.stringify(event) + '\n');
      const timer = setTimeout(() => finish({error:'语音输入超时，请重试。'}), 155000);
      function finish(event) {
        if (active?.child !== child) return;
        active = undefined;
        clearTimeout(timer);
        child.stdin.destroy();
        if (child.exitCode === null) child.kill();
        if (event && !res.destroyed) send(event);
        res.end();
      }
      const failed = () => finish({error:'离线语音引擎启动或转写失败，请检查本机组件。'});
      res.once('close', () => finish());
      child.once('error', failed);
      child.once('close', failed);
      child.stdin.on('error', () => {});
      const lines = createInterface({input:child.stdout});
      lines.on('line', line => {
        if (active?.child !== child) return;
        try {
          const event = JSON.parse(line);
          if (event.state === 'listening' || event.state === 'decoding') send({state:event.state});
          else if (typeof event.text === 'string') finish({text:event.text});
          else if (typeof event.error === 'string') finish({error:event.error});
          else failed();
        } catch { failed(); }
      });
    },
    close() { active?.cancel(); },
  };
}
