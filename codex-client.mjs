import {execFile} from 'node:child_process';
import {stat} from 'node:fs/promises';
import path from 'node:path';

const defaultModel = '';
const effortOrder = ['high','medium','low','minimal','none'];
const packageFamily = 'OpenAI.Codex_2p2nqsd0c76g0';

function commandOutput(executable, args, maxBuffer, signal) {
  return new Promise(resolve => {
    const child = execFile(executable, args, {windowsHide:true, timeout:4500, maxBuffer, signal}, (error, stdout) => resolve(error ? '' : stdout));
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

async function desktopCodex(signal) {
  if (process.platform !== 'win32') return null;
  const dirs = (process.env.PATH || '').split(path.delimiter).map(dir => dir.trim().replace(/^"|"$/g,''));
  const fromPath = dirs.find(dir => path.isAbsolute(dir) && /\\WindowsApps\\OpenAI\.Codex_[^\\]+__2p2nqsd0c76g0\\app\\resources$/i.test(dir));
  if (fromPath) {
    const executable = path.join(fromPath,'codex.exe');
    if (await stat(executable).then(info => info.isFile(), () => false)) return {executable,args:[]};
  }
  // VS Code and Start.cmd may inherit a PATH without the desktop app's resource directory.
  const local = process.env.LOCALAPPDATA;
  if (!local || !process.env.SystemRoot || !await stat(path.join(local,'Packages',packageFamily)).then(info => info.isDirectory(), () => false)) return null;
  const powershell = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const query = "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules'); (Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0').InstallLocation";
  const root = (await commandOutput(powershell,['-NoProfile','-NonInteractive','-Command',query],16384,signal)).trim();
  if (!root || !path.isAbsolute(root)) return null;
  const executable = path.join(root,'app','resources','codex.exe');
  return await stat(executable).then(info => info.isFile(), () => false) ? {executable,args:[]} : null;
}

async function catalog(entry, signal) {
  const output = await commandOutput(entry.executable,[...entry.args,'debug','models'],8*1024*1024,signal);
  try {
    const rows = JSON.parse(output).models;
    return rows.filter(row => row?.visibility === 'list' && typeof row.slug === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(row.slug));
  } catch { return []; }
}

export async function codexProfile(pathEntry, requested, signal) {
  const desktop = process.env.MODELRELAY_CODEX ? null : await desktopCodex(signal);
  const entries = [];
  if (desktop) entries.push(desktop);
  if (pathEntry && (!desktop || desktop.executable !== pathEntry.executable || pathEntry.args.length)) entries.push(pathEntry);
  const model = requested || defaultModel;
  if (!model) return {entry:pathEntry || desktop,model};
  for (const entry of entries) {
    signal?.throwIfAborted();
    const row = (await catalog(entry,signal)).find(item => item.slug === model);
    if (!row) continue;
    const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels.map(level => level?.effort) : [];
    return {entry,model,effort: effortOrder.find(effort => levels.includes(effort))};
  }
  signal?.throwIfAborted();
  // Older clients may have no directory. Still send the exact requested model.
  return {entry:pathEntry || desktop,model,effort:undefined};
}
