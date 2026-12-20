import {execFile,spawn} from 'node:child_process';
import {stat} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const helper=fileURLToPath(new URL('./Step-Key.ps1',import.meta.url));
const powershell=path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
let editor;

export async function showStepKeyEditor(onClose){
  if(process.platform!=='win32') throw Error('需要 Windows 本机窗口。');
  if(editor) return;
  const child=spawn(powershell,['-NoLogo','-NoProfile','-STA','-ExecutionPolicy','Bypass','-File',helper],{windowsHide:true,stdio:'ignore'});
  editor=child;
  child.once('close',()=>{editor=null; if(onClose) void onClose();});
  await new Promise((ok,fail)=>{child.once('spawn',ok);child.once('error',fail);});
  child.unref();
}

export async function stepKeyState(){
  if(process.platform!=='win32') return {configured:false,apiOnly:false};
  const local=process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local');
  const dir=path.join(local,'ModelRelay','StepPlatform');
  const exists=name=>stat(path.join(dir,name)).then(info=>info.isFile() && info.size>0,()=>false);
  const [configured,apiOnly]=await Promise.all([exists('cn-key.dpapi'),exists('cn-api.enabled')]);
  return {configured,apiOnly};
}

export async function readStoredStepKey(){
  try{
    const result=await execute(powershell,['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,'-Mode','UnlockForClient'],{windowsHide:true,timeout:7000,maxBuffer:16384});
    const key=result.stdout.trim();
    if(!key || /\s/.test(key)) throw Error();
    return key;
  }catch{throw Error('无法以当前 Windows 用户解锁阶跃 Key。请在本机重新运行 Step-API.cmd 保存。');}
}
