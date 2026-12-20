import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {findPdfInfo,formatInfo} from '../board-pdf.mjs';

const exec=promisify(execFile);
const options={timeout:18000,windowsHide:true,maxBuffer:1200000,encoding:'utf8'};

// Read just the Word body using a bounded XML reader. No Office, macros or external resources.
const wordReader=String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=[IO.Compression.ZipFile]::OpenRead($env:DESK_INPUT)
try {
  $entry=$archive.GetEntry('word/document.xml')
  if(!$entry -or $entry.Length -gt 12582912){throw 'invalid document'}
  $settings=[Xml.XmlReaderSettings]::new()
  $settings.DtdProcessing='Prohibit'
  $settings.XmlResolver=$null
  $settings.CloseInput=$true
  $settings.MaxCharactersInDocument=12582912
  $reader=[Xml.XmlReader]::Create($entry.Open(),$settings)
  try {
    $out=[Text.StringBuilder]::new()
    $inText=$false
    while($reader.Read()){
      if($inText -and $reader.NodeType -in 'Text','CDATA','Whitespace','SignificantWhitespace'){
        [void]$out.Append($reader.Value)
        if($out.Length -gt 200000){throw 'too long'}
        continue
      }
      if($reader.NamespaceURI -notin 'http://schemas.openxmlformats.org/wordprocessingml/2006/main','http://purl.oclc.org/ooxml/wordprocessingml/main'){continue}
      if($reader.LocalName -eq 't'){$inText=$reader.NodeType -eq 'Element' -and !$reader.IsEmptyElement}
      if($reader.NodeType -eq 'EndElement' -and $reader.LocalName -eq 'p'){[void]$out.AppendLine()}
      if($reader.NodeType -eq 'Element'){
        if($reader.LocalName -in 'br','cr'){[void]$out.AppendLine()}
        if($reader.LocalName -eq 'tab'){[void]$out.Append([char]9)}
      }
    }
    [Console]::Write($out.ToString())
  } finally {$reader.Dispose()}
} finally {$archive.Dispose()}
`;

async function pdf(file,name){
  const info=await findPdfInfo();
  const {stdout}=await exec(info,['-enc','UTF-8','-f','1','-l','12',file],options)
    .catch(()=>{throw Error('无法读取 PDF，请检查文件是否损坏或设置了密码。')});
  const report=formatInfo(stdout,name);
  let warning='';
  try{
    const reader=await findPdfInfo(true);
    const {stdout}=await exec(reader,['-enc','UTF-8','-layout',file,'-'],options);
    const pages=stdout.replace(/\r\n?/g,'\n').split('\f');
    if(pages.at(-1)==='')pages.pop();
    const lines=pages.map((page,i)=>page.trim()?'【第 '+(i+1)+' 页】\n'+page.trim():'').filter(Boolean);
    const text=lines.join('\n\n');
    if(!text)warning='未提取到正文。扫描件请先做 OCR，或把要看的页面截图作为图片添加。';
    else if(text.length>100000)warning='正文超过 10 万字符，请拆分 PDF 后再添加。';
    else return {report,text,warning:lines.length<pages.length?'部分页面没有可提取的正文，已跳过空白页或扫描页。':''};
  }catch(e){warning=e.message.startsWith('此机')?e.message:'正文提取失败或文件过长，请分段导入。'}
  return {report,text:'',warning};
}

export async function readDocument(req,kind,name){
  if(!['pdf','docx'].includes(kind)||!name||name.length>255||/[\x00-\x1f\\/]/.test(name))throw Error('文件名无效。');
  if(req.headers['content-type']!=='application/octet-stream')throw Error('请选择 PDF 或 DOCX。');
  const chunks=[];
  let size=0;
  for await(const chunk of req){
    if((size+=chunk.length)>20*1024*1024)throw Error('单个文档上限为 20 MiB。');
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  if(kind==='pdf'?!bytes.subarray(0,1024).includes('%PDF-'):!bytes.subarray(0,4).equals(Buffer.from('PK\x03\x04')))
    throw Error('文件内容与扩展名不符。');
  const folder=await mkdtemp(path.join(tmpdir(),'desk-read-'));
  const file=path.join(folder,'input.'+kind);
  try{
    await writeFile(file,bytes,{mode:0o600});
    if(kind==='pdf')return await pdf(file,name);
    const shell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const win=process.platform==='win32';
    const args=win?['-NoLogo','-NoProfile','-NonInteractive','-Command',wordReader]:['-I',fileURLToPath(new URL('./docx.py',import.meta.url)),file];
    const {stdout}=await exec(win?shell:'python3',args,{
      ...options,env:{...process.env,DESK_INPUT:file}
    }).catch(e=>{if(!win && e.code==='ENOENT')throw Error('导入 DOCX 需要 Python 3。');throw Error('无法提取 DOCX 正文，请检查密码、文件大小及格式。')});
    const text=stdout.replace(/\r\n?/g,'\n').trim();
    if(!text)throw Error('没有提取到 Word 正文。请改用文本或截图。');
    if(text.length>100000)throw Error('Word 正文超过 10 万字符，请分段导入。');
    return {text};
  }finally{await rm(folder,{recursive:true,force:true,maxRetries:3})}
}
