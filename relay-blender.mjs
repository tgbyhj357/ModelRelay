import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access,lstat,mkdtemp,readFile,readdir,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('./relay-blender.py',import.meta.url));
const windows=process.platform==='win32';
const binary=windows?'blender.exe':'blender';
const limitMs=90000;

async function installed(file){
  if(typeof file!=='string'||!path.isAbsolute(file)||path.basename(file).toLowerCase()!==binary||
     (windows&&!/^[a-z]:[\\/]/i.test(file)))return '';
  try{
    const resolved=await realpath(file);
    if(!(await stat(resolved)).isFile())return '';
    await access(resolved,constants.X_OK);
    return file;
  }catch{return ''}
}

// Only the desktop host can select the executable. Never read a path from the scene.
export async function findBlender(dataDir){
  if(process.env.MODELRELAY_BLENDER)return installed(process.env.MODELRELAY_BLENDER);
  if(dataDir&&path.isAbsolute(dataDir)){
    const file=path.join(dataDir,'blender-path.txt');
    try{
      const meta=await lstat(file);
      if(!meta.isFile()||meta.size>4096)return '';
      return installed((await readFile(file,'utf8')).trim());
    }catch(error){if(error.code!=='ENOENT')return ''}
  }
  const dirs=[];
  if(windows){
    for(const root of new Set([process.env.ProgramW6432,process.env.ProgramFiles,process.env.LOCALAPPDATA&&path.join(process.env.LOCALAPPDATA,'Programs')].filter(Boolean))){
      const parent=path.join(root,'Blender Foundation');
      const versions=await readdir(parent).catch(()=>[]);
      versions.sort((a,b)=>b.localeCompare(a,'en',{numeric:true}));
      for(const name of versions)if(/^Blender [0-9]/i.test(name))dirs.push(path.join(parent,name));
    }
  }else if(process.platform==='darwin')dirs.push('/Applications/Blender.app/Contents/MacOS');
  for(const entry of (process.env.PATH||'').split(path.delimiter)){
    if(path.isAbsolute(entry)&&path.resolve(entry)!==process.cwd())dirs.push(entry);
  }
  for(const dir of new Set(dirs)){
    const found=await installed(path.join(dir,binary));
    if(found)return found;
  }
  return '';
}

const plain=(o,keys)=>o&&Object.getPrototypeOf(o)===Object.prototype&&Object.keys(o).every(k=>keys.includes(k));
const vector=(v,min)=>Array.isArray(v)&&v.length===3&&[0,1,2].every(i=>Number.isFinite(v[i])&&v[i]>=min&&v[i]<=100);

function checked(scene){
  if(!plain(scene,['objects'])||!Array.isArray(scene.objects)||scene.objects.length<1||scene.objects.length>40)
    throw Error('需要提供 1 到 40 个几何体，场景只接受 objects。');
  const names=new Set();
  return {objects:Array.from(scene.objects,(o,i)=>{
    const invalid=message=>{throw Error('物体 '+(i+1)+' '+message)};
    if(!plain(o,['type','name','center','size','color'])||!['box','cylinder','sphere'].includes(o.type))
      invalid('只允许 box、cylinder、sphere，字段限 type、name、center、size、color。');
    if(typeof o.name!=='string'||!o.name.trim()||Buffer.byteLength(o.name)>60||
       !/^[\p{L}\p{M}\p{N} ()（）_-]+$/u.test(o.name)||names.has(o.name.trim()))
      invalid('名称需唯一，只使用文字、数字、空格、括号、下划线和短横线，最长 60 字节。');
    if(!vector(o.center,-100)||!vector(o.size,0.01))invalid('中心及完整尺寸均需三个数字。中心范围 -100 到 100，尺寸范围 0.01 到 100。');
    if(typeof o.color!=='string'||!/^#[0-9a-f]{6}$/i.test(o.color))invalid('颜色需使用 #RRGGBB。');
    names.add(o.name.trim());
    return {type:o.type,name:o.name.trim(),center:[...o.center],size:[...o.size],color:o.color};
  })};
}

function runBlender(exe,cwd,signal){
  const env={HOME:cwd,TMP:cwd,TEMP:cwd,TMPDIR:cwd,BLENDER_USER_RESOURCES:cwd,
    BLENDER_USER_CONFIG:cwd,BLENDER_USER_SCRIPTS:cwd,BLENDER_USER_DATAFILES:cwd,
    LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'};
  if(windows){
    const root=process.env.SystemRoot;
    Object.assign(env,{SystemRoot:root,WINDIR:root,USERPROFILE:cwd,APPDATA:cwd,LOCALAPPDATA:cwd,
      PATH:[path.dirname(exe),path.join(root,'System32'),root].join(';')});
  }
  return new Promise((resolve,reject)=>{
    const args=['--background','--factory-startup','--disable-autoexec','--threads','4',
      '--python-exit-code','1','--python',script];
    const child=spawn(exe,args,{cwd,env,stdio:'ignore',windowsHide:true,shell:false});
    let failure;
    const kill=message=>{failure=message;child.kill('SIGKILL')};
    const abort=()=>kill('已取消 Blender 渲染。');
    const timer=setTimeout(()=>kill('Blender 渲染超过 90 秒，已停止。'),limitMs);
    signal?.addEventListener('abort',abort,{once:true});
    child.once('error',()=>{failure='无法启动 Blender。'});
    child.once('close',code=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if(!failure&&code===0)resolve();
      else reject(Error(failure||'Blender 未能生成场景，请检查版本及本机运行条件。'));
    });
  });
}

export async function renderScene({dir,scene,signal,executable}){
  const data=checked(scene);
  const exe=executable===undefined?await findBlender():await installed(executable);
  if(!exe)throw Error('未找到可用的 Blender。');
  let scratch;
  try{
    if(!path.isAbsolute(dir)||!(await lstat(dir)).isDirectory())throw Error('需要独立的本机任务目录。');
    scratch=await mkdtemp(path.join(dir,'.scene-'));
    await writeFile(path.join(scratch,'input.json'),JSON.stringify(data),{flag:'wx',mode:0o600});
    signal?.throwIfAborted();
    await runBlender(exe,scratch,signal);
    signal?.throwIfAborted();
    const result=JSON.parse(await readFile(path.join(scratch,'measure.json'),'utf8'));
    const files=['scene.blend','preview.png'];
    for(const file of files){
      const meta=await lstat(path.join(scratch,file));
      if(!meta.isFile()||!meta.size)throw Error('Blender 输出不完整。');
    }
    for(const file of files)await rename(path.join(scratch,file),path.join(dir,file));
    return result;
  }catch(error){
    if(signal?.aborted)throw Error('已取消 Blender 渲染。');
    if(error.code||error instanceof SyntaxError||error instanceof TypeError)throw Error('Blender 未能读写任务目录。');
    throw error;
  }finally{if(scratch)await rm(scratch,{recursive:true,force:true,maxRetries:3}).catch(()=>{})}
}
