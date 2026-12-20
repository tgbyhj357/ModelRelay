import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile, readdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createDesk} from '../server.mjs';
import {userRoot} from '../platform.mjs';
import {createUsageCollector} from '../usage-adapters.mjs';
import {skillJob} from '../skills/pipeline.mjs';
import {quickPlan} from '../routing.mjs';
import {makeJob} from '../workflow.mjs';
import {createCanvas} from '@napi-rs/canvas';

const models=['kimi-api','minimax','deepseek','codex'].map(id=>({id,name:id,available:true}));
async function demo(t, clients=[], offline=false) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'relay tests '));
  const calls=[];
  const desk=await createDesk({dataDir,offline,detect:async()=>clients,run:async(id,options)=>{
    calls.push({id,cwd:options.cwd});
    return {text:'Sample answer'};
  }});
  t.after(async()=>{await desk.close();await rm(dataDir,{recursive:true,force:true,maxRetries:3})});
  desk.server.listen(0,'127.0.0.1');
  await once(desk.server,'listening');
  const url='http://127.0.0.1:'+desk.server.address().port;
  const html=await (await fetch(url)).text();
  const token=html.match(/name="desk-token" content="([a-f0-9]{64})"/)?.[1];
  assert.ok(token);
  const api=(endpoint,body,origin=url)=>fetch(url+endpoint,{method:body?'POST':'GET',
    headers:{origin,'x-desk-token':token,'content-type':'application/json'},body:JSON.stringify(body)});
  async function firstJob(){
    for(let i=0;i<100;i++){
      const {jobs}=await (await api('/api/state')).json();
      if(jobs[0]&&!['queued','running'].includes(jobs[0].status))return jobs[0];
      await wait(30);
    }
    assert.fail('Timed out waiting for fixture');
  }
  return {url,api,firstJob,dataDir,calls};
}
test('local HTTP boundary and no implicit connections',async t=>{
  const {url,api,calls}=await demo(t);
  const health=await (await fetch(url+'/health')).json();
  assert.equal(health.app,'modelrelay');
  assert.equal((await fetch(url+'/api/state')).status,403);
  assert.equal((await api('/api/plan',{prompt:'按行去重'},'https://example.invalid')).status,403);
  assert.equal((await fetch(url+'/.env')).status,403);
  assert.deepEqual((await (await api('/api/state')).json()).providers,[]);
  assert.equal((await api('/api/jobs',{lead:'deepseek',prompt:'hello'})).status,400);
  assert.deepEqual(calls,[]);
});
test('offline mode suppresses all providers on startup and refresh',async t=>{
  const {api,calls}=await demo(t,models,true);
  assert.deepEqual((await (await api('/api/refresh',{})).json()).providers,[]);
  assert.equal((await api('/api/step-key-window',{})).status,403);
  assert.equal((await api('/api/jobs',{lead:'minimax',prompt:'hello'})).status,400);
  assert.deepEqual(calls,[]);
});
test('offline preview, execution, persistence, no provider calls',async t=>{
  const {api,calls,firstJob,dataDir}=await demo(t);
  const input={prompt:'按行去重',material:'blue\nred\nblue'};
  const plan=await (await api('/api/plan',input)).json();
  assert.equal(plan.localAction,'dedupe-lines');
  assert.equal((await api('/api/jobs',{...input,localAction:plan.localAction})).status,202);
  const job=await firstJob();
  assert.equal(job.status,'completed');
  assert.equal(job.result,'blue\nred');
  assert.deepEqual(calls,[]);
  await api('/api/learning/settings',{autoSample:false});
  assert.equal(JSON.parse(await readFile(path.join(dataDir,'history.json'),'utf8')).jobs[0].id,job.id);
});
test('manual lead uses only the requested mock',async t=>{
  const {api,firstJob,calls}=await demo(t,models);
  const res=await api('/api/jobs',{lead:'minimax',prompt:'请写一行产品说明'});
  assert.equal(res.status,202);
  const job=await firstJob();
  assert.equal(job.status,'completed');
  assert.equal(job.result,'Sample answer');
  assert.deepEqual(calls.map(x=>x.id),['minimax']);
  assert.equal(job.nativeLead,false);
});
test('explicit routing works with a single provider and blocks PDF path disclosure',()=>{
  const plan=quickPlan({prompt:'请用 MiniMax 起草一份通知'},[models[1]],[]);
  assert.equal(plan.lead,'minimax');
  assert.throws(()=>makeJob({lead:'minimax',prompt:'总结',material:'/documents/sample.pdf'},models),/PDF/);
});
test('usage collector counts a repeated step once',()=>{
  const usage=createUsageCollector('deepseek',()=>{});
  const event={type:'status',phase:'step_end',turn:1,step:1,usage:{inputTokens:10,cacheReadTokens:4,outputTokens:7}};
  usage.accept(event);usage.accept(event);usage.accept({type:'final'});
  assert.equal(usage.current().inputTokens,14);
  assert.equal(usage.current().outputTokens,7);
});
test('portable data roots do not depend on checkout',()=>{
  const home=path.resolve('home');
  assert.equal(userRoot('linux',{XDG_DATA_HOME:home},home),path.join(home,'modelrelay'));
  assert.equal(userRoot('win32',{LOCALAPPDATA:home},home),path.join(home,'ModelRelay'));
  assert.equal(userRoot('darwin',{},home),path.join(home,'Library','Application Support','ModelRelay'));
});
test('native image module, multiple boards, count limit',async()=>{
  const png=createCanvas(8,8).toBuffer('image/png').toString('base64');
  const req={skill:'vision',lead:'kimi-api',images:[png,png],boardReview:true};
  assert.equal(skillJob(req,models).taskType,'boards');
  assert.throws(()=>skillJob({...req,images:Array(9).fill(png)},models),/8/);
  await import('../skills/portrait.mjs');
  await import('../skills/render.cjs');
  await import('../skills/preview.cjs');
});
test('JavaScript sources parse without running provider clients',async()=>{
  for(const dir of ['.','public','vscode','skills','scripts']){
    for(const file of await readdir(dir)){
      if(!/\.[cm]?js$/.test(file))continue;
      const result=spawnSync(process.execPath,['--check',path.join(dir,file)],{encoding:'utf8'});
      assert.equal(result.status,0,result.stderr);
    }
  }
});

test('import a synthetic DOCX with spaces and non-ASCII text',async t=>{
  const python=process.platform==='win32'?'python':'python3';
  const doc=spawnSync(python,['-I','-c',[
    'import io, sys, zipfile',
    'buffer=io.BytesIO()',
    'with zipfile.ZipFile(buffer,"w",zipfile.ZIP_DEFLATED) as doc:',
    '    doc.writestr("word/document.xml",\'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Sample &#x6587;&#x672C;</w:t></w:r></w:p></w:body></w:document>\')',
    'sys.stdout.buffer.write(buffer.getvalue())'
  ].join('\n')]);
  if(doc.error?.code==='ENOENT' && !process.env.CI)return t.skip('Python 3 generates the DOCX fixture');
  assert.equal(doc.status,0,doc.stderr?.toString());
  const {readDocument}=await import('../skills/document.mjs');
  const req=Object.assign([doc.stdout],{headers:{'content-type':'application/octet-stream'}});
  const result=await readDocument(req,'docx','test sample.docx');
  assert.equal(result.text,'Sample 文本');
});
