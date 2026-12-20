import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const deskDir = path.dirname(fileURLToPath(import.meta.url));
const runFile = promisify(execFile);
const installHint = '在工作台目录运行 npm install --prefix .runtime --no-save --no-audit --no-fund @minimax-ai/code@0.8.8';
const accountHint = '在 MiniMax Code 的 /model 选择模型，用 /status 检查账户。主办和返修使用原厂标准模式，最多 12 步，可调用本机启用的工具和配置。smart 由客户端判定工具权限，任务目录不提供系统级隔离。审阅和初读使用轻量模式，仅处理传入的文字，省略本地文件工具、项目指令、MCP 和 Skills。';

function miniMaxCredentialHint(text) {
  if (!/invalid[\s_-]+api[\s_-]*key|api[\s_-]*key[\s_-]+(?:is[\s_-]+)?invalid/i.test(text)) return '';
  return 'MiniMax 拒绝了当前 API 密钥。请在 MiniMax Code 的 /provider 核对使用的是中国站还是国际站，更新该站点对应的 API key 后重试。';
}

async function findLocalPackage() {
  // Only trust workbench-owned installations, independent of the selected project.
  const dirs = [
    path.join(deskDir, '.runtime'),
    ...(process.platform === 'win32' && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, 'ModelRelay', 'runtime')] : []),
  ];
  for (const dir of dirs) {
    const root = path.join(dir, 'node_modules', '@minimax-ai', 'code');
    const cli = path.join(root, 'cli.js');
    try {
      const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      if (pkg.name === '@minimax-ai/code' && pkg.bin?.mcode === './cli.js' && (await stat(cli)).isFile()) {
        return { executable: process.execPath, args: [cli], version: pkg.version };
      }
    } catch { /* Continue to the next installed copy. */ }
  }
  return null;
}

function parseMiniMaxAnswer(stdout, requestedModel) {
  let result;
  try { result = JSON.parse(stdout); }
  catch { throw new Error('MiniMax Code 返回的内容不是可读取的 JSON。请检查 mcode exec 的版本。'); }
  if (result?.schemaVersion !== 1 || result.type !== 'exec.result') {
    throw new Error('MiniMax Code 返回了无法识别的结果格式。');
  }
  if (result.status !== 'succeeded') {
    const keyHint = miniMaxCredentialHint(`${result.error?.code || ''} ${result.error?.message || ''}`);
    if (keyHint) throw new Error(keyHint);
    const statuses = { failed: '执行失败', blocked: '等待人工操作', timeout: '运行超时',
      cancelled: '任务已取消', limit_exceeded: '超出运行限制' };
    throw new Error(`MiniMax Code ${Object.hasOwn(statuses, result.status) ? statuses[result.status] : '未完成'}。请在官方客户端检查本次运行。`);
  }
  if (requestedModel && result.modelReplacement) {
    throw new Error('MiniMax Code 在本次运行中替换了指定的模型。请用 mcode provider list --json 确认可用的 provider/model，再修改工作台模型 ID。');
  }
  const answer = result.output ?? result.answer;
  if (typeof answer !== 'string' || !answer.trim()) {
    throw new Error('MiniMax Code 没有返回可用的正文。');
  }
  return answer.trim();
}

async function officialBillingMode(entry, cwd, signal) {
  // The CLI redacts credentials. Select only its credential source and presence flag.
  // Some builds append a log line after their pretty-printed JSON document.
  let state;
  try {
    const {stdout} = await runFile(entry.executable,[...entry.args,'provider','list','--json'],
      {cwd, signal, timeout:15000, windowsHide:true, maxBuffer:1024*1024});
    const lines = stdout.trim().split(/\r?\n/);
    const start = lines.findIndex(line => line.startsWith('{'));
    const end = lines.findIndex((line,i) => i >= start && line.endsWith('}') && (line === '}' || i === start));
    if (start >= 0 && end >= start) state = JSON.parse(lines.slice(start,end+1).join('\n'));
  } catch { /* Raw diagnostic output can include account information. */ }
  signal?.throwIfAborted();
  if (state?.minimaxModelSource === 'minimax_api_key' &&
      state.providers?.some(p => p.providerId === 'minimax_api' && p.active && p.hasApiKey)) return 'api';
  if (state?.minimaxModelSource === 'token_plan' &&
      state.providers?.some(p => p.providerId === 'minimax_oauth' && p.active)) return 'subscription';
  return 'unknown';
}

export async function getMiniMaxInvocation({ prompt, cwd, signal, detectOnly, nativeLead = false, model, meter = false, resolveCommand, images=[] }) {
  const entry = (!process.env.MODELRELAY_MCODE && await findLocalPackage()) || await resolveCommand('mcode');
  if (!entry) {
    return { available: false, detail: '未检测到官方 MiniMax Code。', hint: installHint };
  }
  const command = entry.version ? `node "${path.relative(deskDir, entry.args[0])}"` : 'mcode';
  const state = {
    available: true,
    detail: `已检测到 MiniMax Code${entry.version ? ' ' + entry.version : ''}。账户连接待运行时验证。`,
    hint: `${accountHint} 在工作台目录运行 ${command} login --region cn（国际账户改用 global），或通过官方 provider set-minimax-key 命令配置 API key。`,
  };
  if (detectOnly) return state;
  const modeArgs = nativeLead
    ? ['--mode', 'standard', '--permission', 'smart', '--max-steps', '12']
    : ['--mode', 'lightweight', '--max-steps', '1'];
  // The desk schedules its own independent reviewer, including when the CLI profile has an advisor.
  const args = [...entry.args, 'exec', ...modeArgs, '--advisor', 'off', '--input', '-', '--input-format', 'text', '--output-format', meter ? 'stream-json' : 'json'];
  const observeMiniMaxRegion = meter && entry.executable === process.execPath && entry.args.length > 0;
  if (observeMiniMaxRegion) {
    const moduleUrl = new URL('./usage-adapters.mjs',import.meta.url).href;
    const loader = 'import {attachMiniMaxRegionProbe as observe} from ' + JSON.stringify(moduleUrl) + ';observe();';
    args.unshift('--import','data:text/javascript,' + encodeURIComponent(loader));
  }
  const requestedModel = model || 'MiniMax-M4';
  // MiniMax Code's session catalog uses "minimax", while its credential selector uses
  // "minimax_api". The credential alias alone is rejected by exec's --effort validation.
  const official = /^(?:(?:minimax_api|minimax)\/)?(MiniMax-M4|MiniMax-M3\.1-Flash)$/i.exec(requestedModel);
  const qualifiedModel = official ? 'minimax/' + (official[1].toLowerCase() === 'minimax-m4' ? 'MiniMax-M4' : 'MiniMax-M3.1-Flash') : requestedModel;
  if (!qualifiedModel.includes('/')) {
    throw new Error('MiniMax Code 的模型 ID 需要写成 provider/model。可填写 MiniMax-M4 简写以使用官方 API，或用 mcode provider list --json 查看当前账户的完整标识。');
  }
  args.push('--model', qualifiedModel);
  const reasoningEffort = official ? 'max' : undefined;
  let identity;
  if (/^minimax\//i.test(qualifiedModel)) {
    const billingMode = await officialBillingMode(entry,cwd,signal);
    if (official && !/^minimax\//i.test(requestedModel) && billingMode !== 'api') {
      throw Error('MiniMax 按量入口需要启用开放平台 Key。请在 MiniMax Code 用 provider set-minimax-key 配置，并用 provider use api-key 选中按量来源。');
    }
    // Both wallet types share the "minimax" session model ID. Bind usage to the
    // active credential source; the transport probe independently records the region.
    identity = {billingMode};
  }
  if (reasoningEffort) args.push('--effort', reasoningEffort);
  if(images.length) {
    if(nativeLead||images.length>8||images.some(file=>!path.isAbsolute(file)))throw Error('图片问答仅支持最多 8 个本机暂存的附件。');
    for(const file of images)args.push('--file',file);
  }
  if (cwd) args.push('--cwd', cwd);
  return { ...state, executable: entry.executable, args, input: prompt, reasoningEffort, identity, stream: meter ? 'minimax' : undefined, observeMiniMaxRegion,
    parse: stdout => parseMiniMaxAnswer(stdout, requestedModel), failureHint: miniMaxCredentialHint };
}
