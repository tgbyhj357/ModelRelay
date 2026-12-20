import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, stat, realpath} from 'node:fs/promises';
import path from 'node:path';

const win = path.win32;
const pageLimit = 12;

function pathsFrom(material) {
  const lines = typeof material === 'string' ? material.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
  if (!lines.length || lines.length > 3) throw Error('请在参考材料中每行粘贴一个本机 PDF 的绝对路径，每次 1–3 个。');
  return lines.map((line, index) => {
    const file = line.startsWith('"') && line.endsWith('"') ? line.slice(1,-1) : line;
    if (process.platform !== 'win32') {
      if (!file.startsWith('/') || file.startsWith('//') || !/\.pdf$/i.test(file) || /[\x00-\x1f]/.test(file) || file.length>4096)
        throw Error('需要本机 PDF 的绝对路径。');
      return file;
    }
    const value = file.replaceAll('/', '\\');
    const parts = value.slice(3).split('\\');
    const invalid = parts.some(p => !p || /[<>:"|?*\x00-\x1f]/.test(p) || /[ .]$/.test(p)
      || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(p));
    if (!/^[a-z]:\\/i.test(value) || invalid || !/\.pdf$/i.test(value) || value.length > 32000) {
      throw Error('第 ' + (index + 1) + ' 行需要本机盘符开头的普通 PDF 绝对路径。');
    }
    return value;
  });
}

function run(file, args, {signal,input} = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve,reject) => {
    const child = execFile(file, args, {encoding:'utf8', windowsHide:true, cwd:win.dirname(file),
      signal, timeout:15000, maxBuffer:256 * 1024}, (error, stdout) => {
      if (signal?.aborted) return reject(new Error('展板预检已取消。'));
      if (error) return reject(new Error(error.killed ? '读取 PDF 超时。' : '未能读取文件，请确认是可访问、无需密码的有效 PDF。'));
      resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
  });
}

// Inspect the drive type before touching file attributes. Reject links and cloud
// placeholders before descending into them. Paths are stdin data, never shell code.
const inspectPaths = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
$files = ConvertFrom-Json ([Console]::In.ReadToEnd())
foreach ($file in $files) {
  try {
    $root = [IO.Path]::GetPathRoot($file)
    $drive = [IO.DriveInfo]::new($root)
    if ($drive.DriveType -notin @('Fixed','Removable','CDRom','Ram')) { 'REMOTE'; continue }
    $current = $root
    $blocked = $false
    foreach ($part in $file.Substring($root.Length).Split([char]92)) {
      $current = [IO.Path]::Combine($current, $part)
      $attributes = [IO.File]::GetAttributes($current)
      # Reparse point, offline, recall-on-open, or recall-on-data-access.
      if (([long]$attributes -band 0x441400) -ne 0) { $blocked = $true; break }
    }
    if ($blocked) { 'LINK' }
    elseif ($attributes -band [IO.FileAttributes]::Directory) { 'MISSING' }
    else { 'OK' }
  } catch { 'MISSING' }
}`;

export async function findPdfInfo(textMode=false) {
  const tool = textMode ? 'pdftotext' : 'pdfinfo';
  const override = process.env.MODELRELAY_POPPLER;
  if (override || process.platform !== 'win32') {
    for (const dir of override ? [override] : ['/usr/bin','/usr/local/bin','/opt/homebrew/bin','/opt/local/bin']) {
      if (!path.isAbsolute(dir)) continue;
      const file = path.join(dir, tool + (process.platform==='win32'?'.exe':''));
      if (await stat(file).then(s=>s.isFile(),()=>false) && await access(file,constants.X_OK).then(()=>true,()=>false)) return file;
    }
    throw Error('此机未找到 '+tool+'，请安装 Poppler 或用 MODELRELAY_POPPLER 指定工具目录。');
  }
  const programRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map(p => win.resolve(p));
  const folders = (process.env.PATH || '').split(';').map(p => p.trim().replace(/^"(.*)"$/,'$1'));
  for (const root of programRoots) folders.push(win.join(root,'poppler','Library','bin'), win.join(root,'poppler','bin'));
  for (const dir of folders) {
    if (!/^[a-z]:[\\/]/i.test(dir) || win.resolve(dir).toLowerCase() === win.resolve(process.cwd()).toLowerCase()) continue;
    const absolute = win.normalize(dir);
    const registered = programRoots.some(root => {
      const rel = win.relative(root,absolute);
      return /^WindowsApps\\OpenAI\.CodexPrimaryRuntime\.[\w.-]+\\dependencies\\native\\poppler\\Library\\bin$/i.test(rel)
        || /^poppler(?:[-.]\d[\d.-]*)?\\(?:Library\\)?bin$/i.test(rel) || /^MiKTeX\\miktex\\bin(?:\\x64)?$/i.test(rel);
    });
    if (!registered && !/^[a-z]:\\texlive\\\d{4}\\bin\\windows$/i.test(absolute)) continue;
    const candidate = win.join(absolute,textMode?'pdftotext.exe':'pdfinfo.exe');
    if (await stat(candidate).then(s=>s.isFile(),()=>false)) return candidate;
  }
  throw Error('此机未找到可信安装路径下的 '+(textMode?'pdftotext':'pdfinfo')+'。请先配置 Poppler 或 TeX Live 的 bin 目录。');
}

export function formatInfo(text, file) {
  const total = Number([...text.matchAll(/^Pages:\s*(\d+)\s*$/gm)].at(-1)?.[1]);
  if (!Number.isSafeInteger(total) || total < 1) throw Error('原厂工具没有返回有效的页数。');
  const sizes = new Map(), rotations = new Map();
  for (const m of text.matchAll(/^Page\s+(?:(\d+)\s+)?size:\s*([\d.]+)\s+x\s+([\d.]+)\s+pts\b/gm)) {
    sizes.set(Number(m[1] || 1), [Number(m[2]),Number(m[3])]);
  }
  for (const m of text.matchAll(/^Page\s+(?:(\d+)\s+)?rot:\s*(-?\d+)\s*$/gm)) rotations.set(Number(m[1] || 1),Number(m[2]));
  const checked = Math.min(total,pageLimit);
  const output = [win.basename(file) + '　共 ' + total + ' 页' + (total > checked ? '（本次预检前 ' + checked + ' 页）' : '')];
  for (let i=1;i<=checked;i++) {
    const size = sizes.get(i), rot = rotations.get(i);
    if (!size || !size.every(n=>Number.isFinite(n) && n>0) || !Number.isInteger(rot) || rot % 90 !== 0) {
      throw Error('第 ' + i + ' 页的图幅或旋转角度无法确认。');
    }
    let [width,height] = size.map(n=>n * 25.4 / 72);
    if (Math.abs(rot) % 180 === 90) [width,height] = [height,width];
    const a1 = Math.abs(Math.min(width,height)-594) <= 1 && Math.abs(Math.max(width,height)-841) <= 1;
    const orientation = Math.abs(width-height) < .05 ? '方形' : width > height ? '横向' : '纵向';
    output.push('第 ' + i + ' 页　' + Number(width.toFixed(1)) + ' × ' + Number(height.toFixed(1)) + ' mm　' + orientation + '　' + (a1 ? 'A1' : '非 A1'));
  }
  return output.join('\n');
}

export async function checkBoardPdf({material,signal}) {
  const files = pathsFrom(material);
  let checks;
  if (process.platform !== 'win32') {
    checks=await Promise.all(files.map(async file=>{
      try {
        if (await realpath(file)!==path.resolve(file)) return 'LINK';
        return (await stat(file)).isFile()?'OK':'MISSING';
      } catch {return 'MISSING'}
    }));
  } else {
  const shell = win.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  await access(shell).catch(()=>{throw Error('此机缺少用于检查本地磁盘类型的 Windows PowerShell。');});
  checks = (await run(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',inspectPaths],{signal,input:JSON.stringify(files)})).trim().split(/\r?\n/);
  }
  if (checks.length !== files.length) throw Error('未能确认所有 PDF 均位于本机磁盘。');
  const binary = await findPdfInfo();
  const messages = {REMOTE:'需要本机驱动器上的文件。', LINK:'请提供已下载到本地的普通文件路径，避开联接、符号链接和云占位符。', MISSING:'文件不存在或没有读取权限。'};
  const results = [];
  let valid = 0;
  for (const [index,file] of files.entries()) {
    signal?.throwIfAborted();
    try {
      if (checks[index] !== 'OK') throw Error(messages[checks[index]] || '无法确认路径。');
      const info = await run(binary,['-enc','UTF-8','-f','1','-l',String(pageLimit),file],{signal});
      results.push(formatInfo(info,file)); valid++;
    } catch (error) {
      signal?.throwIfAborted();
      results.push(win.basename(file) + '　未完成预检。' + error.message);
    }
  }
  if (!valid) throw Error(results.join('\n'));
  return results.join('\n\n');
}
