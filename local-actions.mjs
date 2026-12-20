import {execFile} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';

const executeFile = promisify(execFile);
export const localActions = Object.freeze({
  'attachment-pdf': Object.freeze({id:'attachment-pdf',title:'检查附件页数和图幅',requiresMaterial:true,
    description:'使用导入 PDF 时在本机核验的页数与图幅。'}),
  'disk-inventory': Object.freeze({id:'disk-inventory', title:'盘点 C 盘空间', requiresMaterial:false,
    description:'读取卷容量和三处固定缓存目录的文件大小，供清理前参考。'}),
  'board-text-check': Object.freeze({id:'board-text-check', title:'展板文字预检', requiresMaterial:true,
    description:'按板统计提交的文字，标出完全重复的行和段落在原稿中的位置。'}),
  'dedupe-lines': Object.freeze({id:'dedupe-lines', title:'精确去除重复行', requiresMaterial:true,
    description:'对非空行保留首次出现的版本，保留大小写、空白、段落和原顺序。'}),
  'board-pdf-check': Object.freeze({id:'board-pdf-check', title:'检查 PDF 页数和图幅', requiresMaterial:true,
    description:'参考材料中每行填写一个本机 PDF 的绝对路径，以读取页数和页面尺寸。'}),
});

function dedupeLines(text) {
  const seen = new Set();
  const rows = [];
  for (const match of text.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/g)) {
    const [raw, line, end] = match;
    if (!raw) continue;
    if (line.trim()) {
      if (seen.has(line)) continue;
      seen.add(line);
    }
    rows.push({line, end});
  }
  if (rows.length && !/[\r\n]$/.test(text)) rows.at(-1).end = '';
  return rows.map(({line, end}) => line + end).join('');
}

// Only a standalone heading or a title separated by punctuation opens a new board.
const boardHeading = /^(?:#{1,6}\s*)?(?:[【\[]\s*)?((?:board|展板|画板)\s*[-_#]?\s*(?:\d{1,3}|[一二三四五六七八九十]{1,3})|第?\s*(?:\d{1,3}|[一二三四五六七八九十]{1,3})\s*(?:号|块|张)?\s*展板)(?:\s*[】\]])?\s*(?:[:：|｜—–·-]\s*.*)?$/i;

function collectOccurrence(map, value, where) {
  let item = map.get(value);
  if (!item) {
    item = {count:0, examples:[]};
    map.set(value, item);
  }
  item.count++;
  if (item.examples.length < 6) item.examples.push(where);
}

function repeatSummary(records, title) {
  const groups = [...records].filter(([, item]) => item.count > 1);
  if (!groups.length) return [title + ' 0 组'];
  const lines = [title + ' ' + groups.length + ' 组'];
  for (const [source, {count, examples}] of groups.slice(0, 12)) {
    const chars = Array.from(source.replaceAll('\n', ' ↵ '));
    const excerpt = chars.slice(0, 80).join('') + (chars.length > 80 ? '…' : '');
    lines.push('· “' + excerpt + '” × ' + count + '　' + examples.join('，') + (count > examples.length ? ' 等' : ''));
  }
  if (groups.length > 12) lines.push('已展示前 12 组。');
  return lines;
}

function boardTextCheck(text) {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === '') lines.pop();
  const sections = [];
  const repeatedLines = new Map(), repeatedParagraphs = new Map();
  function addSection(title, first) {
    const section = {title, first, last:first, count:0, chars:0};
    sections.push(section);
    return section;
  }
  let current = null, headings = 0, paragraph = [];
  function endParagraph() {
    if (paragraph.length > 1) {
      const location = current.title + ' 第' + paragraph[0].number + '–' + paragraph.at(-1).number + '行';
      collectOccurrence(repeatedParagraphs, paragraph.map(p=>p.text).join('\n'), location);
    }
    paragraph = [];
  }
  lines.forEach((line, index) => {
    const number = index + 1;
    const heading = boardHeading.exec(line.trim().normalize('NFKC'));
    if (heading) {
      endParagraph();
      current = addSection(heading[1], number);
      headings++;
      return;
    }
    if (!current) current = addSection('未分板文字', number);
    current.last = number;
    if (!line.trim()) { endParagraph(); return; }
    current.count++;
    current.chars += Array.from(line.replace(/\s/gu, '')).length;
    collectOccurrence(repeatedLines, line, current.title + ' 第' + number + '行');
    paragraph.push({number, text:line});
  });
  endParagraph();
  const out = ['展板文字预检', headings ? '识别到 ' + headings + ' 个展板标题。'
    : '未识别到单独成行的展板标题，按整份材料统计。可使用 Board 1、Board 2 或“展板三｜标题”等标记。'];
  for (const s of sections.slice(0,100)) {
    out.push('· ' + s.title + '（原文第' + s.first + '–' + s.last + '行）　正文 ' + s.count + ' 个非空行，' + s.chars + ' 个非空白字符');
  }
  if (sections.length > 100) out.push('已展示前 100 个分区，共 ' + sections.length + ' 个。');
  out.push('', ...repeatSummary(repeatedLines, '完全重复的正文行'), '', ...repeatSummary(repeatedParagraphs, '完全重复的多行段落'),
    '', '统计保留原始行号。字符含标点，分板标题单列。重复匹配区分大小写和原行内的空白，空行分隔段落。画面位置、字号和溢出须查看实际画板。');
  return out.join('\n');
}

// Fixed local PowerShell program. Task text and paths from the request never enter this process.
// FileAttributes.ReparsePoint covers Windows junctions as well as symlinks. Verify ancestors
// of the fixed roots, then walk only plain directories under them, with bounded time and entries.
const diskProgram = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Check-Root([string]$target) {
    if (!$target -or $target -notmatch '^(?i:C):\\') { return 'offDrive' }
    $current = 'C:\'
    $parts = [IO.Path]::GetFullPath($target).Substring(3).Split('\')
    foreach ($part in $parts) {
        if (!$part) { continue }
        $current = [IO.Path]::Combine($current,$part)
        $attributes = [IO.File]::GetAttributes($current)
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return 'reparse' }
    }
    if (!($attributes -band [IO.FileAttributes]::Directory)) { return 'notDirectory' }
    return 'ok'
}
function Read-Footprint([string]$target) {
    $info = [ordered]@{ state='ok'; bytes=[long]0; files=0; reviewed=0; links=0; access=0; other=0; limit=$null }
    try { $info.state = Check-Root $target }
    catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException]) { $info.state = 'missing' }
        elseif ($cause -is [UnauthorizedAccessException]) { $info.state = 'denied' }
        else { $info.state = 'unreadable' }
    }
    if ($info.state -ne 'ok') { return $info }
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push($target)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($pending.Count -and !$info.limit) {
        $dir = $pending.Pop()
        try {
            # A directory can be replaced while the scan is in progress.
            if ((Check-Root $dir) -ne 'ok') { $info.links++; continue }
            $here = [IO.DirectoryInfo]::new($dir)
            foreach ($child in $here.EnumerateFileSystemInfos()) {
                if ($timer.ElapsedMilliseconds -ge 1800) { $info.limit='time'; break }
                if ($info.reviewed -ge 8000) { $info.limit='count'; break }
                $info.reviewed++
                try {
                    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { $info.links++; continue }
                    if ($child.Attributes -band [IO.FileAttributes]::Directory) { $pending.Push($child.FullName); continue }
                    $info.bytes += $child.Length
                    $info.files++
                } catch {
                    if ($_.Exception.GetBaseException() -is [UnauthorizedAccessException]) { $info.access++ } else { $info.other++ }
                }
            }
        } catch {
            $denied = $_.Exception.GetBaseException() -is [UnauthorizedAccessException]
            if ($dir -eq $target -and $info.reviewed -eq 0) {
                if ($denied) { $info.state='denied' } else { $info.state='unreadable' }
                return $info
            }
            if ($denied) { $info.access++ } else { $info.other++ }
        }
        if ($timer.ElapsedMilliseconds -ge 1800 -and $pending.Count) { $info.limit='time' }
    }
    return $info
}
$drive = [IO.DriveInfo]::new('C')
if (!$drive.IsReady) { throw 'C drive unavailable' }
$capacity = $drive.TotalSize
$free = $drive.TotalFreeSpace
$app = [Environment]::GetFolderPath('LocalApplicationData')
$win = [Environment]::GetFolderPath('Windows')
$records = @(
    (Read-Footprint ([IO.Path]::Combine($app,'Temp')))
    (Read-Footprint ([IO.Path]::Combine($win,'Temp')))
    (Read-Footprint ([IO.Path]::Combine($app,'D3DSCache')))
)
[ordered]@{capacity=$capacity;free=$free;records=$records} | ConvertTo-Json -Depth 4 -Compress
`;

const rootLabels = ['当前用户的 LocalAppData\\Temp','Windows\\Temp','当前用户的 D3DSCache'];
const rootStatus = {missing:'目录不存在', denied:'无权访问', reparse:'路径含重解析点，已跳过',
  offDrive:'目录不在 C 盘，已跳过', notDirectory:'路径不是目录', unreadable:'无法读取目录状态'};

function bytes(value) {
  if (value >= 1024 ** 3) return (value / 1024 ** 3).toFixed(2) + ' GiB';
  if (value >= 1024 ** 2) return (value / 1024 ** 2).toFixed(2) + ' MiB';
  if (value >= 1024) return (value / 1024).toFixed(2) + ' KiB';
  return value + ' B';
}

async function diskInventory(signal) {
  if (process.platform !== 'win32') throw Error('C 盘盘点需要在 Windows 本机运行。');
  const exe = path.win32.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const program = Buffer.from(diskProgram,'utf16le').toString('base64');
  let report;
  try {
    const result = await executeFile(exe,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',program],
      {windowsHide:true, timeout:12_000, maxBuffer:64*1024, signal, encoding:'utf8'});
    report = JSON.parse(result.stdout.replace(/^\uFEFF/,'').trim());
    if (!(report.capacity > 0) || !Number.isFinite(report.free) || report.records?.length !== rootLabels.length) throw Error();
  } catch (error) {
    signal?.throwIfAborted();
    throw Error(error.killed ? '磁盘读取超时，本次未取得完整盘点。' : '无法从本机读取 C 盘空间或系统目录。');
  }
  const rows = ['C 盘清理前盘点','卷容量 ' + bytes(report.capacity) + '，已用 ' + bytes(report.capacity - report.free) + '，剩余 ' + bytes(report.free),''];
  report.records.forEach((r, i) => {
    if (r.state !== 'ok') { rows.push('· ' + rootLabels[i] + '　' + (rootStatus[r.state] || '无法读取')); return; }
    const notes = [];
    if (r.limit) notes.push(r.limit === 'time' ? '已达到扫描时限' : '已达到 8,000 项扫描上限');
    if (r.links) notes.push('跳过 ' + r.links + ' 个重解析点');
    if (r.access) notes.push(r.access + ' 项无权读取');
    if (r.other) notes.push(r.other + ' 项消失或无法读取');
    rows.push('· ' + rootLabels[i] + '　' + (notes.length ? '已读部分 ' : '') + bytes(r.bytes) + '（' + r.files + ' 个文件）' +
      (notes.length ? '，' + notes.join('，') : ''));
  });
  rows.push('','目录大小按已枚举文件的逻辑长度计算，可释放容量取决于占用和文件状态。此次仅盘点上述三处，未删除任何文件。');
  return rows.join('\n');
}

export async function runLocalAction(id, {material = '', signal} = {}) {
  signal?.throwIfAborted();
  if (!Object.hasOwn(localActions,id)) throw Error('未知本地工具。');
  if (id === 'disk-inventory') return diskInventory(signal);
  if (typeof material !== 'string' || !material.length || (id !== 'dedupe-lines' && !material.trim())) {
    throw Error('请先在参考材料栏粘贴或导入需要处理的原文。');
  }
  if (material.length > 100_000) throw Error('本地文字工具每次支持最多 100,000 字符。');
  if(id==='attachment-pdf')return material;
  if (id === 'board-pdf-check') {
    const {checkBoardPdf} = await import('./board-pdf.mjs');
    return checkBoardPdf({material,signal});
  }
  return id === 'board-text-check' ? boardTextCheck(material) : dedupeLines(material);
}
