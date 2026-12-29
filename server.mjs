import {dataHome} from './platform.mjs';
import {detectTools,loadArtifact,outputDir} from './relay-tools.mjs';
import {kimiVision} from './skills/vision.mjs';
import {relayQueue,route} from './mcp-queue.mjs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { randomBytes,createHmac } from 'node:crypto';
import {readDocument} from './skills/document.mjs';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir, writeFile, rename, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import {detectGemini,geminiModels} from './gemini-client.mjs';
import { detectClients, runClient } from './native-clients.mjs';
import { makeJob, makePlanningJob, executeJob, resumeJob } from './workflow.mjs';
import { quickPlan } from './routing.mjs';
import {observe,report,rateable,category,dueForSample} from './learning.mjs';
import { summarizeBilling, updateMeter } from './billing.mjs';
import { showStepKeyEditor, stepKeyState } from './step-key.mjs';
import { voiceController } from './voice.mjs';
import {skillJob,executeSkill,artifactDir} from './skills/pipeline.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const {version:release} = JSON.parse(await readFile(path.join(here,'package.json'),'utf8'));
const textTypes = new Map([['/', ['index.html','text/html']], ['/app.js',['app.js','text/javascript']], ['/style.css',['style.css','text/css']]]);
const terminal = new Set(['completed','failed','cancelled']);
const problem = (code, message) => Object.assign(new Error(message), {code});

async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw problem(415,'需要 JSON 请求。');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > (req.url==='/api/skills/vision'?33_800_000:req.url==='/api/skills/live2d'?8_600_000:700_000)) throw problem(413,'请求超过大小上限。');
    chunks.push(chunk);
  }
  try { const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (body && typeof body === 'object' && !Array.isArray(body)) return body; }
  catch {}
  throw problem(400,'JSON 格式无效。');
}

export async function createDesk({ offline=false, dataDir = offline ? path.join(dataHome(),'offline') : dataHome(), detect = detectClients, run = runClient, voice = voiceController() } = {}) {
  if (offline) {
    detect=async()=>[];
    run=async()=>{throw Error('已启用离线模式。')};
  }
  await mkdir(dataDir, {recursive:true, mode:0o700});
  const history = path.join(dataDir,'history.json');
  const token = randomBytes(32).toString('hex');
  const reportKey=randomBytes(32);
  const signReport=text=>createHmac('sha256',reportKey).update(text).digest('hex');
  let readingFiles=0;
  const pending = new Map();
  let jobs = [];
  let ledger = [];
  let autoSample=false,lastTrial=0;
  let archivedBilling = [];
  let archivedLocalCompleted = 0;
  let deepseekCurrency = '';
  try {
    const saved=JSON.parse(await readFile(history,'utf8'));
    if (Array.isArray(saved)) jobs=saved;
    else if (saved?.version===2 && Array.isArray(saved.jobs) && Array.isArray(saved.archivedBilling)) {
      jobs=saved.jobs; archivedBilling=saved.archivedBilling;
      if(Array.isArray(saved.learning))ledger=saved.learning;
      autoSample=saved.autoSample===true;
      if(Number.isFinite(saved.lastTrial))lastTrial=saved.lastTrial;
      if (Number.isSafeInteger(saved.archivedLocalCompleted) && saved.archivedLocalCompleted >= 0) archivedLocalCompleted=saved.archivedLocalCompleted;
      if (['CNY','USD'].includes(saved.billingSettings?.deepseekCurrency)) deepseekCurrency=saved.billingSettings.deepseekCurrency;
    } else throw Error('任务历史文件格式异常。');
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const stageRoot = await mkdtemp(path.join(os.tmpdir(),'official-desk-'));
  const [initial,tools]=await Promise.all([detect(),detectTools(dataDir)]);
  let providers=initial;
  const toolStatus={blender:!!tools.blender,python:!!tools.python,git:!!tools.git};
  let active = null;
  let closed = false;
  let saving = null;
  let dirty = false;
  let storageError = '';
  function persist() {
    dirty=true;
    if (saving) return;
    saving=(async()=>{
      while (dirty) {
        dirty=false;
        try {
          const snapshot=JSON.stringify({version:2,jobs,learning:ledger,autoSample,lastTrial,archivedBilling,archivedLocalCompleted,billingSettings:{deepseekCurrency}});
          await writeFile(history + '.new',snapshot,{mode:0o600});
          await rename(history + '.new',history);
          storageError='';
        } catch { storageError='保存本机历史失败，请检查目录写入权限及剩余空间。'; }
      }
    })().finally(()=>{saving=null;if (dirty) persist();});
  }
  function pruneHistory() {
    const removed=jobs.filter(j=>terminal.has(j.status)).slice(30);
    if (!removed.length) return;
    const archive=summarizeBilling(removed,archivedBilling,archivedLocalCompleted);
    archivedBilling=archive.groups;
    archivedLocalCompleted=archive.localCompleted;
    const excess=new Set(removed);
    jobs=jobs.filter(j=>!excess.has(j));
  }
  for (const job of jobs) {
    // Older Step Code returned an all-zero placeholder for a rejected login, before any usage receipt.
    for (const stage of job.stages || []) {
      const m=stage.meter;
      if (stage.provider==='kimi-api' && stage.status==='completed' && m?.state==='usage' && !m.estimateRange) {
        stage.meter=updateMeter(stage);
      }
      if(stage.provider==='stepfun' && stage.status==='failed' && m?.source==='Step Code' && m.partial &&
          m.amount==null && [m.inputTokens,m.outputTokens,m.cachedInputTokens,m.cacheWriteTokens].every(n=>n===0)) {
        stage.meter=updateMeter({...stage,meter:undefined});
      }
    }
    if (terminal.has(job.status)) continue;
    job.status = 'cancelled';
    job.error = '工作台上次运行已中断。';
    for (const stage of job.stages) {
      if (stage.status === 'running') {stage.status='cancelled'; stage.error=job.error; if(stage.provider!=='local') stage.meter=updateMeter(stage);}
      if (stage.status === 'pending') stage.status = 'skipped';
    }
    job.finishedAt = new Date().toISOString();
  }
  for(const job of [...jobs].reverse())if(!ledger.some(x=>x.job===job.id)&&!job.resumedBy)observe(ledger,job);
  if (jobs.length) {pruneHistory();persist();}
  let quotaGeneration=0;
  function refreshGeminiQuota(job) {
    if(closed || detect!==detectClients || !job.stages.some(s=>s.startedAt&&Object.hasOwn(geminiModels,s.provider)))return;
    const generation=++quotaGeneration;
    detectGemini().then(rows=>{
      if(closed||generation!==quotaGeneration)return;
      providers=providers.map(p=>rows.find(row=>row.id===p.id)||p);
    }).catch(()=>{});
  }
  const pump = async () => {
    if (active || closed) return;
    const job = jobs.findLast(j => j.status === 'queued');
    if (!job) return;
    const controller = new AbortController();
    active = {job, controller};
    const material = pending.get(job.id) || '';
    pending.delete(job.id);
    const execute=job.kind==='skill'?executeSkill:executeJob;
    try { await execute(job,material,{runClient:run,tools,vision:run===runClient?kimiVision:undefined,root:stageRoot,dataDir,history:jobs,signal:controller.signal,changed:persist,deepseekCurrency,ledger}); }
    finally { active = null; refreshGeminiQuota(job); observe(ledger,job); pruneHistory(); persist(); if (!closed) setImmediate(pump); }
  };
  function cancel(job) {
    if (active?.job.id === job.id) {active.controller.abort(); return;}
    if (job.status !== 'queued') return;
    pending.delete(job.id);
    job.status='cancelled'; job.error='任务已取消。'; job.finishedAt=new Date().toISOString();
    for (const stage of job.stages) if (stage.status==='pending') stage.status='skipped';
    pruneHistory(); persist();
  }
  const sources=new WeakMap();
  const relay=relayQueue({
    getProviders:()=>providers,getJobs:()=>jobs,ledger,cancel,dataDir,tools,sources,
    enqueue(job,material){
      if(storageError)throw Error(storageError);
      if(closed||jobs.filter(j=>!terminal.has(j.status)).length>=6)throw Error('队列已满，请稍后用原任务凭据重试。');
      jobs.unshift(job);pending.set(job.id,material);persist();setImmediate(pump);
    },
    async save(job){
      if(job.kind==='tools')observe(ledger,job);
      persist();await saving;
      if(storageError)throw Error(storageError);
    }
  });
  const server = http.createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' vscode-webview: vscode-file:");
    const json = (code,x) => { res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'}); res.end(JSON.stringify(x)); };
    try {
      const port = server.address()?.port;
      const host = req.headers.host;
      if (!['127.0.0.1:'+port, 'localhost:'+port].includes(host)) throw problem(403,'仅接受本机连接。');
      if (req.headers.origin && req.headers.origin !== 'http://'+host) throw problem(403,'请求来源不匹配。');
      const uri = req.url;
      if (req.method === 'GET' && uri === '/health') return json(200,{app:'modelrelay',version:1,relay:1,release,offline});
      if (req.method === 'GET' && textTypes.has(uri)) {
        const [file,type] = textTypes.get(uri);
        const raw = await readFile(path.join(here,'public',file),'utf8');
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});
        return res.end(uri === '/' ? raw.replace('__DESK_TOKEN__',token) : raw);
      }
      if (req.headers['x-desk-token'] !== token) throw problem(403,'请重新打开本机工作台。');
      if (req.method === 'GET' && uri === '/api/state') {
        const step=providers.find(p=>p.id==='stepfun');
        if (detect===detectClients && step && !step.available && (await stepKeyState()).configured) {
          const {detectStep}=await import('./step-client.mjs');
          Object.assign(step,await detectStep());
        }
        return json(200,{offline,windows:process.platform==='win32',providers,jobs,toolStatus,learning:{...report(ledger,providers),autoSample,rateable:jobs.filter(rateable).map(j=>j.id)},billing:summarizeBilling(jobs,archivedBilling,archivedLocalCompleted),billingSettings:{deepseekCurrency},workspaceMode:'每个模型阶段使用独立临时目录。',storageError});
      }
      const toolFile=/^\/api\/tools\/([a-f0-9-]{36})\/(preview|open)$/.exec(uri);
      if(toolFile){
        const job=jobs.find(j=>j.kind==='tools'&&j.id===toolFile[1]&&j.toolFiles?.length);
        if(!job)throw problem(404,'未找到该工具产物。');
        if(toolFile[2]==='preview'&&req.method==='GET'){
          const buffer=await loadArtifact(dataDir,job,'preview.png').catch(()=>null);
          if(!buffer)throw problem(404,'没有有效的场景预览。');
          res.writeHead(200,{'Content-Type':'image/png'});return res.end(buffer);
        }
        if(toolFile[2]==='open'&&req.method==='POST'){
          await readJson(req);
          const dir=await outputDir(dataDir,job);
          const exe=process.platform==='win32'?path.join(process.env.SystemRoot,'explorer.exe'):process.platform==='darwin'?'open':'xdg-open';
          const child=spawn(exe,[dir],{stdio:'ignore',detached:true,windowsHide:false,shell:false});
          await new Promise((ok,fail)=>{child.once('spawn',ok);child.once('error',fail)});child.unref();
          return json(200,{ok:true});
        }
        throw problem(405,'不支持的操作。');
      }
      const artifact=/^\/api\/artifacts\/([a-f0-9-]{36})\/(initial|revision)\/(review|play|folder)$/.exec(uri);
      if(artifact){
        const [,id,version,action]=artifact;
        const job=jobs.find(j=>j.id===id&&j.kind==='skill'&&j.artifact);
        if(!job)throw problem(404,'任务不存在。');
        const dir=path.join(artifactDir(dataDir,id),version);
        if(action==='review'&&req.method==='GET'){
          const img=await readFile(path.join(dir,'review.png'));
          res.writeHead(200,{'Content-Type':'image/png'});return res.end(img);
        }
        if(req.method==='POST'&&['play','folder'].includes(action)){
          await readJson(req);
          const exe=process.platform==='win32'?path.join(process.env.SystemRoot,'explorer.exe'):process.platform==='darwin'?'open':'xdg-open';
          const proc=spawn(exe,[action==='folder'?dir:path.join(dir,'preview.html')],{detached:true,stdio:'ignore',windowsHide:false});
          await new Promise((ok,fail)=>{proc.once('spawn',ok);proc.once('error',fail)});proc.unref();
          return json(200,{ok:true});
        }
      }
      if (req.method !== 'POST') throw problem(404,'未找到该入口。');
      if(uri==='/api/import/pdf'||uri==='/api/import/docx'){
        if(readingFiles>=3)throw problem(429,'正在读取其他文档，请稍后重试。');
        readingFiles++;
        try{
          const doc=await readDocument(req,uri.split('/').at(-1),decodeURIComponent(req.headers['x-file-name']||''));
          if(doc.report)doc.proof=signReport(doc.report);
          return json(200,doc);
        }catch(e){throw problem(400,e.code?'无法在本机读取文档。':e.message)}
        finally{readingFiles--}
      }
      const body = await readJson(req);
      if(uri==='/api/tools/jobs'){
        if(!body.toolMode)throw problem(400,'请选择本机工具。');
        if(storageError)throw problem(500,storageError);
        if(closed||jobs.filter(j=>!terminal.has(j.status)).length>=6)throw problem(429,'队列已满，请稍后重试。');
        let task;
        try{task=route({...body,task:body.prompt},providers,ledger,tools)}
        catch(e){throw problem(400,e.code||e instanceof TypeError?'工具任务参数无效。':e.message)}
        const {job,material}=task;
        if(material&&job.toolMode!=='github'){
          job.hadReference=true;sources.set(job,material);
        }
        jobs.unshift(job);pending.set(job.id,material);persist();setImmediate(pump);
        return json(202,{ok:true,id:job.id,jobId:job.id});
      }
      if(uri==='/api/relay'){
        if(req.headers.origin!=='http://'+host)throw problem(403,'需要本机工作台发起请求。');
        try{return json(200,await relay(body))}
        catch(e){throw problem(400,e.code||e instanceof TypeError?'工作台无法处理此请求。':e.message)}
      }
      if(body.localAction==='attachment-pdf'){
        if(!Array.isArray(body.reports)||!body.reports.length||body.reports.length>8||
          !body.reports.every(r=>typeof r?.report==='string'&&r.proof===signReport(r.report)))
          throw problem(400,'预检记录已失效，请重新添加 PDF。');
        body.material=body.reports.map(r=>r.report).join('\n\n');
      }
      if (uri === '/api/voice/start' || uri === '/api/voice/stop') {
        if (closed || req.headers.origin !== 'http://'+host) throw problem(403,'需要本机工作台发起语音输入。');
        return voice.handle(uri,body,res);
      }
      if(uri === '/api/step-key-window') {
        if (offline) throw problem(403,'离线模式下不配置密钥。');
        await showStepKeyEditor(async()=>{try{if(!closed) providers=await detect();}catch{}});
        return json(200,{ok:true});
      }
      if (uri === '/api/billing-settings') {
        if (!['','CNY','USD'].includes(body.deepseekCurrency)) throw problem(400,'DeepSeek 账单币种无效。');
        deepseekCurrency=body.deepseekCurrency; persist(); await saving;
        if (storageError) throw problem(500,storageError);
        return json(200,{ok:true,billingSettings:{deepseekCurrency}});
      }
      if (uri === '/api/refresh') {quotaGeneration++;providers=await detect(); return json(200,{ok:true,providers});}
      if (uri === '/api/plan' && (!body.method || body.method==='local')) {
        try {
          const plan=quickPlan(body,providers,ledger);
          if(autoSample&&dueForSample(plan,body,ledger,lastTrial))plan.autoSample=true;
          return json(200,plan);
        } catch(e) {throw problem(400,e.message);}
      }
      if(uri==='/api/learning/settings'){
        if(typeof body.autoSample!=='boolean')throw problem(400,'抽测设置无效。');
        autoSample=body.autoSample;persist();await saving;
        if(storageError)throw problem(500,storageError);
        return json(200,{ok:true});
      }
      const vote=/^\/api\/jobs\/([a-f0-9-]+)\/feedback$/.exec(uri);
      if(vote){
        const job=jobs.find(j=>j.id===vote[1]);
        if(!job||!rateable(job)||!['adopt','edit','reject',''].includes(body.feedback))throw problem(400,'当前结果无法评价。');
        job.feedback=body.feedback;
        observe(ledger,job);persist();await saving;
        if(storageError)throw problem(500,storageError);
        return json(200,{ok:true});
      }
      if (uri === '/api/plan' && body.method!=='model') throw problem(400,'规划方式无效。');
      const resume = /^\/api\/jobs\/([a-f0-9-]+)\/resume$/.exec(uri);
      const skill=uri==='/api/skills/live2d'?'live2d':uri==='/api/skills/vision'?'vision':'';
      if (uri === '/api/jobs' || uri === '/api/plan' || skill || resume) {
        if (closed || jobs.filter(j=>!terminal.has(j.status)).length >= 6) throw problem(429,'队列已满，请稍后重试。');
        let job;
        if (skill){
          try{job=skillJob({...body,skill},providers)}catch(e){throw problem(400,e.message)}
        }else if (resume) {
          const previous=jobs.find(j=>j.id===resume[1]);
          if (!previous) throw problem(404,'原任务已归档或不存在。');
          if (previous.resumedBy) throw problem(409,'已经续跑过，请查看新任务。');
          try {job=resumeJob(previous,body,providers);} catch(e) {throw problem(400,e.message);}
          job.learningRoot=previous.learningRoot||previous.id;
          job.taskType=previous.taskType||category(previous.prompt);
          previous.resumedBy=job.id;
        } else {
          try {job=uri==='/api/plan' ? makePlanningJob(body,providers) : makeJob(body,providers);} catch(e) {throw problem(400,e.message);}
          if(['routed','task'].includes(job.kind)){
            let plan;
            try{plan=quickPlan(body,providers,ledger);}catch{/* Manual assignments may diverge from smart routing. */}
            job.taskType=plan?.taskType||category(job.prompt);
            if(job.kind==='routed'&&plan?.recommendation&&body.lead===plan.lead)job.recommendation=plan.recommendation;
            if(body.trial){
              if(!plan?.trial||plan.trial!==body.trial||!job.recommendation||!job.quality||
                job.nativeLead||body.reviewer2||body.plan.steps.length)throw problem(400,'对照条件已变化，请重新预览。');
              if(body.autoSample&&(!autoSample||!dueForSample(plan,body,ledger,lastTrial)))throw problem(409,'抽测条件已变化，请重新预览。');
              job.trial=plan.trial;lastTrial=Date.now();
            }
          }
        }
        jobs.unshift(job);
        pending.set(job.id,skill==='vision'?{images:body.images||[body.png],text:body.material||''}:skill==='live2d'?body.png:body.material||'');
        persist(); setImmediate(pump);
        return json(202,{ok:true,id:job.id,jobId:job.id,job});
      }
      const match = /^\/api\/jobs\/([a-f0-9-]+)\/cancel$/.exec(uri);
      if (match) {
        const job = jobs.find(j=>j.id===match[1]);
        if (!job) throw problem(404,'没有找到这项任务。');
        cancel(job); return json(200,{ok:true,id:job.id});
      }
      throw problem(404,'未找到该入口。');
    } catch (e) { if (!res.headersSent) json(typeof e.code==='number' ? e.code : 500,{error:typeof e.code==='number' ? e.message : '本地工作台处理请求失败。'}); else res.end(); }
  });
  return {server, async close() {
    closed=true;
    voice.close();
    for (const job of jobs) if (!terminal.has(job.status)) cancel(job);
    const stopped = server.listening ? new Promise(resolve=>server.close(resolve)) : Promise.resolve();
    server.closeIdleConnections();
    while (active) await new Promise(resolve=>setTimeout(resolve,40));
    await saving; await stopped; await rm(stageRoot,{recursive:true,force:true}).catch(()=>{});
  }};
}

function openPage(url) {
  const proc = process.platform === 'win32' ? spawn('rundll32.exe',['url.dll,FileProtocolHandler',url],{windowsHide:true,detached:true,stdio:'ignore'}) : spawn(process.platform === 'darwin'?'open':'xdg-open',[url],{detached:true,stdio:'ignore'});
  proc.on('error',()=>console.log(url)); proc.unref();
}
async function main() {
  const args=process.argv.slice(2);
  const arg=(flag,otherwise)=>args.includes(flag) ? args[args.indexOf(flag)+1] : otherwise;
  const offline=args.includes('--offline');
  const port=Number(arg('--port',process.env.MODELRELAY_PORT || (offline?41932:41931)));
  if (!Number.isInteger(port)||port<1||port>65535) throw Error('端口无效。');
  const url='http://127.0.0.1:'+port;
  try {
    const data=await (await fetch(url+'/health',{signal:AbortSignal.timeout(800),redirect:'error'})).json();
    if (data.app==='modelrelay' && data.version===1) {
      if(data.offline!==offline || data.release!==release || args.includes('--data-dir') || process.env.MODELRELAY_DATA_DIR){console.error('该端口已有其他实例，请换端口或关闭原服务。');process.exitCode=1;return;}
      console.log(url); if (args.includes('--open')) openPage(url); return;
    }
  } catch {}
  const app=await createDesk({dataDir:arg('--data-dir',undefined),offline});
  try {await new Promise((ok,fail)=>{app.server.once('error',fail);app.server.listen(port,'127.0.0.1',ok);});}
  catch(e) {await app.close(); throw e;}
  console.log('ModelRelay '+url);
  if (args.includes('--open')) openPage(url);
  process.once('SIGINT',()=>app.close());
  process.once('SIGTERM',()=>app.close());
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(e=>{console.error(e.message);process.exitCode=1;});
