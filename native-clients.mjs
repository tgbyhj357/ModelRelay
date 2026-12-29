import {detectGemini,geminiModels,runGemini} from './gemini-client.mjs';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createUsageCollector, jsonLines } from './usage-adapters.mjs';
import { codexProfile } from './codex-client.mjs';
import os from 'node:os';
import path from 'node:path';

const windows = process.platform === 'win32';
const runTimeoutMs = 20 * 60 * 1000;
const stdoutLimit = 2 * 1024 * 1024;
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const officialPackages = {
  dsh: '@deepseek-ai/dsh',
  codex: '@openai/codex',
  claude: '@anthropic-ai/claude-code',
  mcode: '@minimax-ai/code',
};
const clients = {
  deepseek: { name: 'DeepSeek Harness', hint: '请配置支持 headless 只读模式的 DeepSeek Harness。' },
  minimax: { name: 'MiniMax Code', hint: '请安装官方 MiniMax Code，并在其客户端完成登录或配置。' },
  codex: { name: 'Codex CLI', hint: '请安装官方 Codex CLI，并在终端运行 codex 完成首次配置。' },
  claude: { name: 'Claude Code', hint: '请安装官方 Claude Code，并在终端运行 claude 完成首次配置。' },
  'kimi-account': { name: 'Kimi Code · 账号', hint: '请在 Kimi 账号专用资料目录完成原厂客户端登录和模型配置。' },
  'kimi-api': { name: 'Kimi Code · API', hint: '请在 Kimi API 专用资料目录完成原厂客户端接口和模型配置。' },
  stepfun: { name: '阶跃 Step 5', hint: '在官方 Step Code 完成登录，或配置阶跃开放平台 Key，再点重新检测。' },
};

function isKimi(id) {
  return id === 'kimi-account' || id === 'kimi-api';
}

async function isFile(file) {
  try { return (await stat(file)).isFile(); }
  catch { return false; }
}

async function npmInvocation(modules, command, packageName) {
  const root = path.join(modules, packageName);
  try {
    const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
    if (metadata.name !== packageName) return null;
    const entry = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.[command];
    if (typeof entry !== 'string') return null;
    const file = path.resolve(root, entry);
    if (!file.startsWith(root + path.sep) || !(await isFile(file))) return null;
    if (windows && file.toLowerCase().endsWith('.exe')) return { executable: file, args: [] };
    if (/\.[cm]?js$/i.test(file)) return { executable: process.execPath, args: [file] };
    if (!windows) {
      await access(file, constants.X_OK);
      return { executable: file, args: [] };
    }
  } catch { /* Missing or incomplete installation. Look for another official entry. */ }
  return null;
}

async function resolveCommand(command) {
  const override = process.env['MODELRELAY_'+command.toUpperCase()];
  if (override) {
    if (!path.isAbsolute(override) || !(await isFile(override)) || (windows && !/\.exe$/i.test(override))) return null;
    await access(override, windows ? constants.F_OK : constants.X_OK);
    return {executable:override,args:[]};
  }
  const packageName = officialPackages[command];
  if (!packageName) return null;
  const dirs = (process.env.PATH || '').split(path.delimiter)
    .map(dir => dir.trim().replace(/^"|"$/g, ''))
    .filter(dir => path.isAbsolute(dir));
  if (windows) {
    dirs.push(path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm'));
    dirs.push(path.join(os.homedir(), '.local', 'bin'));
  }
  for (const dir of new Set(dirs)) {
    const file = path.join(dir, command + (windows ? '.exe' : ''));
    if (await isFile(file)) {
      try {
        await access(file, windows ? constants.F_OK : constants.X_OK);
        return { executable: file, args: [] };
      } catch { /* Continue with npm package resolution. */ }
    }
    const modules = path.basename(dir) === '.bin' ? path.dirname(dir) : path.join(dir, 'node_modules');
    const invocation = await npmInvocation(modules, command, packageName);
    if (invocation) return invocation;
  }
  return null;
}

// Query only the local CLI's sign-in method. Never return account details or a diagnostic.
function billingIdentity(id, entry, cwd, signal) {
  const args = id === 'codex' ? ['login','status'] : ['auth','status','--json'];
  return new Promise(resolve => {
    const process = execFile(entry.executable,[...entry.args,...args],{cwd,signal,timeout:3500,maxBuffer:32768,windowsHide:true},(error,stdout,stderr) => {
      if (error) return resolve({});
      if (id === 'codex') {
        const status = (stdout + '\n' + stderr).split(/\r?\n/).map(line => line.trim());
        if (status.includes('Logged in using ChatGPT')) return resolve({billingMode:'subscription'});
        if (status.some(line => /^Logged in using (?:an? )?API key\b/i.test(line))) return resolve({billingMode:'api'});
      } else {
        try {
          const auth = JSON.parse(stdout);
          if (auth.loggedIn === true && auth.apiProvider === 'firstParty') {
            if (['claude.ai','oauth'].includes(auth.authMethod) && ['pro','max','team','enterprise'].includes(auth.subscriptionType)) return resolve({billingMode:'subscription'});
            if (['api_key','apiKey','api-key'].includes(auth.authMethod)) return resolve({billingMode:'api'});
          }
        } catch { /* Older CLI output. */ }
      }
      resolve({});
    });
    process.stdin?.end();
  });
}

async function getInvocation(id, options) {
  if (id === 'deepseek') {
    // Use the installed headless CLI directly. Never run a user-supplied shell string.
    const entry = await resolveCommand('dsh');
    if (!entry) return {available:false,detail:'未找到 dsh，请先安装支持只读模式的 DeepSeek Harness。'};
    if (entry.executable === process.execPath) {
      const [major, minor, patch] = process.versions.node.split('.').map(Number);
      if (!(major===24 && (minor>22 || minor===22 && patch>=3) || major>26 || major===26 && (minor>13 || minor===13 && patch>=1))) {
        return {available:false,detail:'请使用兼容 DSH 的 Node 版本，或通过 MODELRELAY_DSH 指定独立可执行文件。'};
      }
    }
    const flags=['headless','--permission-mode','read-only','--approval-policy','never'];
    return {available:true,detail:'DSH · headless 只读模式，使用本机模型配置。',executable:entry.executable,
      args:[...entry.args,...flags,...(options.meter?['--json']:[]),'-'],input:options.prompt,
      stream:options.meter?'deepseek':undefined};
  }
  if (id === 'minimax') {
    const { getMiniMaxInvocation } = await import('./minimax-client.mjs');
    return getMiniMaxInvocation({ ...options, resolveCommand });
  }
  const pathEntry = await resolveCommand(id);
  const profile = id === 'codex' ? await codexProfile(pathEntry,options.model,options.signal) : null;
  const entry = profile ? profile.entry : pathEntry;
  if (!entry) return { available: false, detail: '未找到可用的官方命令行程序。' };
  const base = { available: true, detail: '检测到本机官方命令行程序。', ...entry, input: options.prompt };
  if (options.detectOnly) {
    if (profile?.model) return {...base, suggestedModel:profile.model, reasoningEffort:profile.effort,
      detail:`Codex CLI · ${profile.model}${profile.effort ? ' · 推理档 '+profile.effort : ''}`};
    return base;
  }
  if (options.meter) base.identity = await billingIdentity(id,entry,options.cwd,options.signal);
  const model = profile ? profile.model : options.model;
  const modelArgs = model ? ['--model', model] : [];
  if (id === 'codex') {
    const effortArgs = profile.effort ? ['-c',`model_reasoning_effort="${profile.effort}"`] : [];
    return { ...base, reasoningEffort:profile.effort, stream: options.meter ? 'codex' : undefined, args: [...entry.args, 'exec', ...(options.meter ? ['--json'] : []), ...modelArgs, ...effortArgs, '--sandbox', 'read-only', '--ephemeral',
      ...(options.images||[]).flatMap(file=>['--image',file]), '--skip-git-repo-check', '--color', 'never', '--output-last-message', options.lastMessage, '-'] };
  }
  const toolList = options.nativeLead ? 'Read,Grep,Glob' : '';
  return { ...base, env:{...process.env,CLAUDE_CODE_EFFORT_LEVEL:'max'}, reasoningEffort:'max', stream: options.meter ? 'claude' : undefined, args: [...entry.args, '-p', ...modelArgs, '--tools', toolList, '--strict-mcp-config',
    '--no-session-persistence', ...(options.meter ? ['--verbose','--output-format','stream-json'] : ['--output-format','json'])], parse: parseClaude };
}

function parseClaude(stdout) {
  let record;
  try { record = JSON.parse(stdout); }
  catch { throw new Error('Claude Code 返回了无法读取的结果。请确认官方程序支持 JSON 输出。'); }
  if (record?.type !== 'result' || record.is_error || record.subtype !== 'success') {
    throw new Error('Claude Code 未返回成功结果。请在官方客户端检查登录状态和用量。');
  }
  return record.result;
}

export async function detectClients() {
  const gemini=detectGemini();
  const existing=await Promise.all(Object.entries(clients).map(async ([id, { name, hint }]) => {
    try {
      let state;
      if (id === 'stepfun') {
        const { detectStep } = await import('./step-client.mjs');
        state = await detectStep();
      } else if (isKimi(id)) {
        const { detectKimi } = await import('./kimi-client.mjs');
        state = await detectKimi(id);
      } else {
        state = await getInvocation(id, { detectOnly: true });
      }
      return {
        id, name, available: Boolean(state.available), detail: state.detail,
        ...(state.suggestedModel ? {suggestedModel:state.suggestedModel} : {}),
        ...(state.reasoningEffort ? {reasoningEffort:state.reasoningEffort} : {}),
        hint: state.hint || (state.available ? '模型和账户由本机客户端管理。首次运行时会验证服务连接。' : hint),
      };
    } catch {
      return { id, name, available: false, detail: '无法定位客户端或其启动组件。', hint };
    }
  }));
  return [...existing,...await gemini];
}

function terminateTree(child) {
  if (!child.pid) return Promise.resolve();
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { child.kill('SIGKILL'); }
    return Promise.resolve();
  }
  // The official entry may have spawned a second executable (npm launcher or Harness).
  // Kill descendants while the root PID still exists; do not kill the root first.
  return new Promise(resolve => {
    const system = process.env.SystemRoot || 'C:\\Windows';
    const killer = spawn(path.join(system, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
      { stdio: 'ignore', windowsHide: true, timeout: 5000, shell: false });
    const finish = () => { if (child.exitCode === null && !child.signalCode) child.kill(); resolve(); };
    killer.once('error', finish);
    killer.once('close', finish);
  });
}

function invoke(command, { cwd, signal, name, discardStdout, usage }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('任务已取消。')); return; }
    const child = spawn(command.executable, command.args, {
      cwd, env:command.env, shell: false, windowsHide: true, detached: !windows, stdio: command.observeMiniMaxRegion ? ['pipe','pipe','pipe','pipe'] : ['pipe','pipe','pipe'],
    });
    let stopReason;
    let termination;
    let bytes = 0;
    let mightNeedLogin = false;
    let clientFailureHint = '';
    let modelUnavailable = false;
    let stderrTail = '';
    const chunks = [];
    if (command.identity) usage.setContext(command.identity);
    if (command.observeMiniMaxRegion) {
      const observed = new Set();
      let suffix = '';
      child.stdio[3].on('data', chunk => {
        const lines = (suffix + chunk.toString('ascii')).split('\n');
        suffix = lines.pop().slice(-8);
        for (const value of lines) if (['cn','global','other'].includes(value)) observed.add(value);
        const only = [...observed][0];
        usage.setContext({ region: observed.size === 1 && only !== 'other' ? only : undefined });
      });
    }
    let finalRecord;
    const stream = command.stream && jsonLines(record => {
      usage.accept(record);
      if (command.stream === 'claude' && record.type === 'result') finalRecord = JSON.stringify(record);
      if (command.stream === 'minimax' && record.type === 'exec.completed' && record.result) finalRecord = JSON.stringify(record.result);
      if (command.stream === 'deepseek' && record.type === 'final' && typeof record.text === 'string') finalRecord = record.text;
    });
    const stop = reason => {
      if (stopReason) return;
      stopReason = reason;
      termination = terminateTree(child);
    };
    const cancel = () => stop('任务已取消。');
    const timer = setTimeout(() => stop('官方客户端超过 20 分钟未结束，任务已终止。'), runTimeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    child.stdin.on('error', () => {}); // A CLI rejected before reading stdin. Its exit status is authoritative.
    child.stdout.on('data', chunk => {
      if (stream) { if (!stopReason) stream.write(chunk); return; }
      if (discardStdout || stopReason) return;
      bytes += chunk.length;
      if (bytes > stdoutLimit) { stop('官方客户端的回复超过 2 MiB，请缩小任务范围。'); return; }
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      const message = stderrTail + chunk.toString('utf8');
      stderrTail = message.slice(-256);
      if (!clientFailureHint && command.failureHint) clientFailureHint = command.failureHint(message);
      if (!modelUnavailable) {
        modelUnavailable = /model[_ -]not[_ -]found|not supported.{0,100}ChatGPT account|(?:unknown|unsupported) model(?:\s+id)?|model (?:does not exist|is not available)/i.test(message);
      }
      if (!mightNeedLogin) {
        mightNeedLogin = /authentication failed|unauthorized|not logged in|please (?:sign|log) in|invalid api key|insufficient[_ ]quota/i.test(message);
      }
    });
    child.once('error', () => {
      cleanup();
      reject(new Error(`${name} 启动失败，请检查本机安装与执行权限。`));
    });
    child.once('close', async code => {
      cleanup();
      if (stream) stream.end();
      if (termination) await termination;
      if (stopReason) reject(new Error(stopReason));
      else if (code !== 0) {
        // Some CLIs write provider failures to their JSON stdout instead of stderr.
        if (!clientFailureHint && command.failureHint) clientFailureHint = command.failureHint(finalRecord || Buffer.concat(chunks).toString('utf8'));
        if (clientFailureHint) { reject(new Error(clientFailureHint)); return; }
        if (modelUnavailable) {
          reject(new Error(`${name} 报告该模型不存在或当前账户无权使用。请在官方客户端确认可用模型，然后在工作台修改对应的模型 ID 并重试。`));
          return;
        }
        const hint = mightNeedLogin ? '请核对官方客户端的登录状态、权限和额度。' : '请在官方客户端检查登录、网络和版本。';
        reject(new Error(`${name} 退出（${code ?? '收到终止信号'}）。${hint}`));
      } else if (finalRecord && Buffer.byteLength(finalRecord) > stdoutLimit) reject(new Error('官方客户端的回复超过 2 MiB，请缩小任务范围。'));
      else resolve(stream ? finalRecord || '' : Buffer.concat(chunks).toString('utf8'));
    });
    if (signal?.aborted) cancel();
    child.stdin.end(command.input ?? '', 'utf8');
  });
}

async function readLastMessage(file) {
  const handle = await open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    if (size > stdoutLimit) throw new Error('回复超过 2 MiB。');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

export async function runClient(id, { prompt, cwd, signal, nativeLead = false, model = '', onUsage, onReasoningEffort, images=[] }) {
  if (!Object.hasOwn(clients, id) && !Object.hasOwn(geminiModels,id)) throw new Error('未知客户端。');
  if (typeof model !== 'string' || (model && !modelIdPattern.test(model))) throw new Error('模型 ID 格式无效。');
  if (id === 'deepseek' && model) throw new Error('DeepSeek Harness 使用本机配置的模型。');
  if (isKimi(id) && model) throw new Error('Kimi 使用对应资料目录已配置的模型。');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('任务内容为空。');
  if (signal?.aborted) throw new Error('任务已取消。');
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('需要任务专用工作目录。');
  const workdir = await realpath(cwd);
  if (!(await stat(workdir)).isDirectory()) throw new Error('任务工作目录不存在。');
  if (Object.hasOwn(geminiModels,id)) return runGemini(id,{prompt,cwd:workdir,signal,model,images,onReasoningEffort});
  if (id === 'stepfun') {
    if (model && model !== 'step-5') throw Error('此入口固定使用阶跃正式模型 step-5。');
    const { runStep } = await import('./step-client.mjs');
    signal?.throwIfAborted();
    return runStep({prompt,cwd:workdir,signal,model:'step-5',onUsage,onReasoningEffort});
  }
  if (isKimi(id)) {
    const { runKimi } = await import('./kimi-client.mjs');
    signal?.throwIfAborted();
    return runKimi(id, { prompt, cwd: workdir, signal, model, nativeLead: nativeLead === true, onUsage, onReasoningEffort });
  }
  const meter = typeof onUsage === 'function';
  const usage = createUsageCollector(id,onUsage);
  const temp = id === 'codex' ? await mkdtemp(path.join(os.tmpdir(), 'agent-desk-answer-')) : null;
  const lastMessage = temp && path.join(temp, 'reply.txt');
  try {
    const command = await getInvocation(id, {
      prompt, cwd: workdir, signal, lastMessage, temp, meter, model, nativeLead: nativeLead === true, detectOnly: false, images,
    });
    if (!command.available) throw new Error(command.hint || clients[id].hint);
    if (command.reasoningEffort) onReasoningEffort?.(command.reasoningEffort);
    const stdout = await invoke(command, { cwd: workdir, signal, name: clients[id].name, discardStdout: id === 'codex', usage });
    let answer;
    if (id === 'codex') {
      try { answer = await readLastMessage(lastMessage); }
      catch { throw new Error('Codex CLI 未生成可读取的最终回复，或回复超过 2 MiB。'); }
    } else {
      answer = command.parse ? command.parse(stdout) : stdout;
    }
    if (typeof answer !== 'string' || !answer.trim()) throw new Error(`${clients[id].name} 返回空结果。`);
    const snapshot = usage.current();
    return { text: answer.trim(), ...(snapshot ? { usage: snapshot } : {}) };
  } finally {
    if (temp) await rm(temp,{recursive:true,force:true}).catch(() => {});
  }
}
