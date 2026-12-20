import {execFile, spawn} from 'node:child_process';
import {stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {jsonLines, sumUsage} from './usage-adapters.mjs';
import {stepKeyState, readStoredStepKey} from './step-key.mjs';

const execute = promisify(execFile);
const model = 'step-5';
const reasoningEffort = 'max';
const api = 'https://api.stepfun.com/v1';
const timeout = 20 * 60 * 1000;
const instruction = '在 Step Code 中登录 Step Plan 或 Step 开放平台，或为工作台设置国内开放平台 STEP_API_KEY。';
const profiles = {
  step_plan: {name:'Step Plan 国内订阅', region:'cn', billingMode:'subscription', base:'https://api.stepfun.com/step_plan'},
  step_plan_oversea: {name:'Step Plan 国际订阅', region:'global', billingMode:'subscription', base:'https://api.stepfun.ai/step_plan'},
  platform_cn: {name:'Step 国内开放平台 API', region:'cn', billingMode:'api', base:api},
  platform_oversea: {name:'Step 国际开放平台 API', region:'global', billingMode:'api', base:'https://api.stepfun.ai/v1'},
};

function cliEnvironment() {
  // Use Step's own current-user sign-in. Do not pass keys belonging to other clients or endpoint overrides.
  const keys = new Set(['path','pathext','userprofile','home','homedrive','homepath','appdata','localappdata',
    'systemroot','windir','temp','tmp','tmpdir','comspec','programfiles','programfiles(x86)','lang','lc_all',
    'https_proxy','http_proxy','all_proxy','no_proxy','systemdrive']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>keys.has(k.toLowerCase())));
  return {...env,STEP_AUTO_RESUME:'0',NO_COLOR:'1'};
}

async function connection(signal) {
  if (process.env.STEP_API_KEY?.trim()) {
    const configured = process.env.STEP_BASE_URL?.replace(/\/+$/, '');
    if (configured && ![api,'https://api.stepfun.com'].includes(configured)) {
      return {available:false,detail:'当前 STEP_BASE_URL 与国内开放平台不一致，请核对密钥签发地区。'};
    }
    return {available:true,detail:'国内开放平台 API · step-5 · 按量',direct:'environment'};
  }
  const saved=await stepKeyState();
  if(saved.configured) return {available:true,detail:'国内开放平台 API · step-5 · 本机保存的按量 Key',direct:'stored'};
  if(saved.apiOnly) return {available:false,detail:'等待国内开放平台 Key。',hint:'请在本机 Step 5 密钥窗口填写国内开放平台 API Key。'};
  const file=path.join(os.homedir(),'.stepcode','bin',process.platform==='win32'?'step.exe':'step');
  if (!await stat(file).then(s=>s.isFile(),()=>false)) return {available:false,detail:'未检测到官方 Step Code 命令行程序或国内开放平台 Key。'};
  try {
    const {stdout}=await execute(file,['login','status','--json'],{cwd:os.tmpdir(),env:cliEnvironment(),
      windowsHide:true,timeout:8500,maxBuffer:64*1024,signal});
    const auth=JSON.parse(stdout);
    if (!auth.loggedIn || auth.validity!=='valid') return {available:false,detail:'Step Code 已安装，当前登录状态未通过验证。'};
    const profile=Object.hasOwn(profiles,auth.profile) ? profiles[auth.profile] : undefined;
    if (!profile || auth.loginMethod !== (profile.billingMode==='subscription' ? auth.profile : 'api_key'))
      return {available:false,detail:'Step Code 的地区或计费身份尚未确认，请在原厂客户端选择登录入口。'};
    const listing=await execute(file,['--no-extensions','--no-context-files','--no-update-check','--list-models',model],
      {cwd:os.tmpdir(),env:{...cliEnvironment(),STEP_BASE_URL:profile.base},windowsHide:true,timeout:8500,maxBuffer:128*1024,signal});
    const catalog=listing.stdout.replace(/\x1b\[[0-9;]*m/g,'');
    if (!/^\s*step\s+step-5(?:\s|$)/im.test(catalog)) {
      return {available:false,detail:profile.name+'已登录，CLI 目录未列出正式版 step-5。',hint:'可在原厂核对当前账户的模型权限，或配置国内开放平台 Key。'};
    }
    return {available:true,file,profile,detail:profile.name+' · Step Code · step-5'};
  } catch {
    signal?.throwIfAborted();
    return {available:false,detail:'Step Code 登录状态暂时不可用，请检查登录或网络，再点重新检测。'};
  }
}

export async function detectStep() {
  const {available,detail,hint}=await connection();
  return {available,detail,hint:hint || (available ? '固定使用正式版 step-5，只处理本次提交的文本。' : instruction)};
}

const count = n=>Number.isSafeInteger(n) && n>=0 ? n : undefined;
function stepError(status) {
  if (status===401) return '阶跃未接受此身份（HTTP 401），请在原厂平台检查登录或密钥。';
  if (status===403) return '阶跃拒绝了本次 step-5 访问（HTTP 403），请在当前计费账户检查模型权限。';
  if (status===402) return '阶跃报告余额或套餐额度不足。';
  if (status===429) return '阶跃报告限速或额度已用完，请稍后重试或检查账户用量。';
  return '阶跃请求未完成'+(status ? '（HTTP '+status+'）' : '')+'。';
}

async function apiRequest(direct,prompt,signal,onUsage) {
  const key=direct==='stored' ? await readStoredStepKey() : process.env.STEP_API_KEY;
  if(typeof key!=='string' || !key.trim()) throw Error('未读取到国内开放平台 Key，请在本机重新配置。');
  signal.throwIfAborted();
  const res=await fetch(api+'/chat/completions',{method:'POST',redirect:'error',signal,
    headers:{Authorization:'Bearer '+key.trim(),'Content-Type':'application/json'},
    body:JSON.stringify({model,messages:[{role:'user',content:prompt}],reasoning_effort:reasoningEffort,stream:false})});
  if (!res.ok) {await res.body?.cancel(); throw Error(stepError(res.status));}
  const chunks=[];
  let bytes=0;
  for await (const chunk of res.body) {
    bytes+=chunk.byteLength;
    if (bytes>4*1024*1024) throw Error('阶跃响应超过单次读取上限。');
    chunks.push(chunk);
  }
  let data;
  try {data=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw Error('阶跃响应格式异常。');}
  if (!data || typeof data!=='object') throw Error('阶跃响应格式异常。');
  const used=data.usage;
  const actual=typeof data.model==='string' && /^[a-z\d._-]{1,120}$/i.test(data.model) ? data.model : undefined;
  let usage;
  if (used && typeof used==='object') {
    const nested=count(used.prompt_tokens_details?.cached_tokens), flat=count(used.cached_tokens);
    const cached=nested!==undefined && flat!==undefined && nested!==flat ? undefined : (nested??flat);
    usage={model:actual,source:'Step 国内开放平台',region:'cn',billingMode:'api',inputTokens:count(used.prompt_tokens),
      outputTokens:count(used.completion_tokens),cachedInputTokens:cached,partial:!actual || count(used.prompt_tokens)===undefined || count(used.completion_tokens)===undefined};
    onUsage?.(usage);
  }
  if (actual!==model) throw Error('阶跃未确认实际使用正式版 step-5。');
  const choice=data.choices?.[0];
  if (choice?.finish_reason!=='stop' || typeof choice.message?.content!=='string' || !choice.message.content.trim())
    throw Error('Step 5 未返回完整正文，请缩短任务或检查账号额度。');
  return {text:choice.message.content.trim(),usage};
}

function cliRequest(route,{prompt,cwd,signal,onUsage}) {
  const args=['-p','--mode','json','--provider','step','--model',model,'--thinking',reasoningEffort,'--no-tools','--no-extensions',
    '--no-skills','--no-context-files','--no-prompt-templates','--no-themes','--no-session','--no-approve','--no-update-check',
    '--non-interactive-approval','deny'];
  return new Promise((resolve,reject)=>{
    const proc=spawn(route.file,args,{cwd,signal,windowsHide:true,stdio:['pipe','pipe','pipe'],
      env:{...cliEnvironment(),STEP_BASE_URL:route.profile.base}});
    const calls=[];
    let text='', usage, actual, mixed=false, incomplete=false, reason='';
    const stream=jsonLines(event=>{
      if(event.type==='agent_settled' && event.failure) reason='Step Code 未能完成本次任务。';
      const m=event.message;
      if(event.type!=='message_end' || m?.role!=='assistant') return;
      const reported=typeof m.model==='string' && /^[a-z\d._-]{1,120}$/i.test(m.model) ? m.model : undefined;
      if(calls.length && reported!==actual) mixed=true;
      actual=reported;
      const u=m.usage||{}, input=count(u.input), read=count(u.cacheRead), write=count(u.cacheWrite), output=count(u.output);
      if (['error','aborted'].includes(m.stopReason) && ![input,read,write,output].some(n=>n>0)) {
        // Step emits a synthetic zeroed Usage even when a request fails before inference.
        // Keep previous real requests partial; never register a subscription call for a refusal.
        const code=Number(String(m.errorMessage || '').match(/\b(401|402|403|429)\b/)?.[1]);
        reason=code ? stepError(code) : 'Step Code 未完成本轮回复，请检查账户用量与模型权限。';
        return;
      }
      // Step's normalized input excludes both cache buckets. An incomplete split cannot establish inclusive input.
      const inclusive=input!==undefined && read!==undefined && write!==undefined ? count(input+read+write) : undefined;
      calls.push({inputTokens:inclusive,outputTokens:output,cachedInputTokens:read,cacheWriteTokens:write});
      const meter={...sumUsage(calls),source:'Step Code',model:mixed?undefined:actual,region:route.profile.region,billingMode:route.profile.billingMode};
      incomplete ||= !actual || inclusive===undefined || output===undefined || m.stopReason==='error' || m.stopReason==='aborted';
      if(Object.hasOwn(meter,'outputTokens') || Object.hasOwn(meter,'inputTokens')){
        usage={...meter,partial:true};
        onUsage?.(usage);
      }
      if(reported!==model || m.provider!=='step') reason='Step Code 未确认实际使用原厂 step-5。';
      if(m.stopReason==='error' || m.stopReason==='aborted' || m.stopReason==='length' || m.incomplete) {
        const code=Number(String(m.errorMessage || '').match(/\b(401|402|403|429)\b/)?.[1]);
        reason=code ? stepError(code) : 'Step Code 未完成本轮回复，请检查账户用量与模型权限。';
      }
      text=Array.isArray(m.content)?m.content.filter(c=>c.type==='text' && typeof c.text==='string').map(c=>c.text).join('').trim():'';
    });
    proc.stdout.on('data',chunk=>stream.write(chunk)); proc.stdout.on('end',()=>stream.end());
    proc.stderr.resume();
    proc.on('error',()=>reject(Error(signal.aborted?'Step 5 任务已取消或超时。':'无法启动原厂 Step Code。')));
    proc.on('close',code=>{
      if (code!==0 || reason || !text || signal.aborted) {reject(Error(reason||'Step Code 未返回完整正文，请检查登录或网络。')); return;}
      if(usage) {usage={...usage,partial:incomplete||mixed}; onUsage?.(usage);}
      resolve({text,usage});
    });
    proc.stdin.on('error',()=>{});proc.stdin.end(prompt,'utf8');
  });
}

export async function runStep({prompt,cwd,signal,model:requested=model,onUsage,onReasoningEffort}) {
  if(requested!==model || typeof prompt!=='string' || !prompt.trim()) throw Error('Step 5 需要有效的文本任务。');
  const deadline=AbortSignal.timeout(timeout);
  const combined=signal ? AbortSignal.any([signal,deadline]) : deadline;
  combined.throwIfAborted();
  const route=await connection(combined);
  if(!route.available) throw Error(route.detail);
  onReasoningEffort?.(reasoningEffort);
  return route.direct ? apiRequest(route.direct,prompt,combined,onUsage) : cliRequest(route,{prompt,cwd,signal:combined,onUsage});
}
