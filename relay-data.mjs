import {spawn} from 'node:child_process';
import {lstat,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('./relay-data.py',import.meta.url));
const win=process.platform==='win32';
const flags=['-I','-S','-B','-X','utf8'];
const env=win?{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR}:{LANG:'C'};

export const dataHelp='材料必须是含表头的 CSV/TSV。params 所有键均可选。delimiter 为 auto、csv 或 tsv。依次执行 filters（数组，每项 {field,op,value}，全部条件同时成立，eq、ne、contains 精确文本，gt、gte、lt、lte 纯数字），dedupe（字段名数组，保留首行），groupBy（分组字段名数组，须配 metrics），metrics（数组，每项 {op,field,as}。op 为 count、sum、avg、min、max，count 统计行数无需 field。as 为结果列名，默认 count 或 op_字段名），sort（数组，每项 {field,desc,numeric}，后两项为可选布尔值，数值排序设 numeric:true），select（输出字段名数组）。统计后只剩分组字段和统计结果列。示例 {"filters":[{"field":"状态","op":"eq","value":"已完成"}],"metrics":[{"op":"sum","field":"金额","as":"合计"}]}。仅传这些参数，禁止代码、文件路径和命令。';

// Only this module supplies argv. All model-controlled values travel through stdin.
function invoke(executable,args,cwd,input,timeout,signal){
  return new Promise((resolve,reject)=>{
    const cancelled=()=>Object.assign(Error('已取消本机数据处理。'),{name:'AbortError'});
    if(signal?.aborted)return reject(cancelled());
    const child=spawn(executable,args,{cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']});
    let failure,bytes=0;
    const chunks=[];
    const stop=error=>{failure??=error;child.kill('SIGKILL')};
    const abort=()=>stop(cancelled());
    const timer=setTimeout(()=>stop(Error('本机数据处理超时，请缩小材料。')),timeout);
    signal?.addEventListener('abort',abort,{once:true});
    child.stdout.on('data',chunk=>{
      bytes+=chunk.length;
      if(bytes>32_768)stop(Error('核查摘要过长，请减少列数。'));
      else chunks.push(chunk);
    });
    child.on('error',()=>{failure??=Error('无法启动本机 Python。')});
    child.stdin.on('error',()=>{failure??=Error('无法向本机 Python 发送数据。')});
    child.once('close',code=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if(failure)return reject(failure);
      if(code!==0)return reject(Error('本机数据处理未完成，请检查 Python 和目录权限。'));
      try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}
      catch{reject(Error('本机数据处理未返回有效结果。'))}
    });
    child.stdin.end(input,'utf8');
  });
}

export async function findPython(){
  const dirs=new Set();
  if(win&&process.env.LOCALAPPDATA){
    for(const parent of ['Python','Programs/Python']){
      const base=path.join(process.env.LOCALAPPDATA,parent);
      for(const folder of (await readdir(base).catch(()=>[])).sort().reverse()){
        if(/^python(?:core-)?3[.\d-]+$/i.test(folder))dirs.add(path.join(base,folder));
      }
    }
  }
  for(const d of (process.env.PATH||'').split(path.delimiter)){
    if(path.isAbsolute(d)&&!/^\\\\|[\\/]WindowsApps[\\/]?$/i.test(d))dirs.add(d);
  }
  if(!win)for(const d of ['/opt/homebrew/bin','/usr/local/bin','/usr/bin'])dirs.add(d);
  const probe='import json,sys; print(json.dumps(sys.executable if sys.version_info >= (3,9) else ""))';
  let attempts=0;
  for(const dir of dirs){
    for(const filename of win?['python.exe','python3.exe','py.exe']:['python3','python']){
      const bin=path.join(dir,filename);
      if(!(await stat(bin).catch(()=>null))?.isFile())continue;
      if(++attempts>5)return '';
      try{
        const args=[...(filename==='py.exe'?['-3']:[]),...flags,'-c',probe];
        const actual=await invoke(bin,args,path.dirname(script),'',1800);
        if(typeof actual==='string'&&path.isAbsolute(actual)&&await stat(actual).then(s=>s.isFile()))return actual;
      }catch{/* Try the next installed Python. */}
    }
  }
  return '';
}

export async function processData({dir,material,params={},signal,executable}){
  if(typeof material!=='string'||!material.trim()||material.length>100_000)
    throw Error('请提供不超过 100,000 字符且带表头的 CSV/TSV 参考材料。');
  if(!params||typeof params!=='object'||Array.isArray(params))throw Error('数据操作参数必须是 JSON 对象。');
  let encoded;
  try{encoded=JSON.stringify(params,(_,v)=>{
    if(typeof v==='number'&&(!Number.isFinite(v)||Math.abs(v)>Number.MAX_SAFE_INTEGER))throw Error();
    return v;
  })}catch{throw Error('参数必须是 JSON，精确小数和超长整数请用字符串表示。')}
  if(!encoded||Buffer.byteLength(encoded)>12_000)throw Error('数据操作参数过长，请减少条件。');
  if(!path.isAbsolute(dir)||!(await lstat(dir).catch(()=>null))?.isDirectory()||
     (await readdir(dir).catch(()=>[1])).length)throw Error('需要空白的独立任务目录。');
  const python=executable||await findPython();
  if(!python||!path.isAbsolute(python))throw Error('未检测到可用的 Python 3.9 或以上版本。');
  const result=await invoke(python,[...flags,script],dir,JSON.stringify({material,params:JSON.parse(encoded)}),8000,signal);
  if(result?.error)throw Error(result.error);
  if(!result?.verified)throw Error('数据文件回读核查未通过。');
  return result;
}
