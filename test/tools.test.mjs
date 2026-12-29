import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {route,relayQueue} from '../mcp-queue.mjs';
import {detectTools,outputDir,loadArtifact} from '../relay-tools.mjs';
import {executeJob} from '../workflow.mjs';

const providers=['minimax','kimi-api','codex','deepseek','stepfun','gemini-neon','gemini-carbon'].map(id=>({id,name:id,available:true}));
const done={tool:'finish',answer:'交付版本',evidence:'已核对实际返回值'};
const writing={task:'编写简报',toolMode:'files',checks:{contains:'修订'}};
const tools=await detectTools();
async function prep(t,input,steps){
  const dir=await mkdtemp(path.join(tmpdir(),'relay_tools-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}));
  const calls=[];
  const {job,preview,material}=route(input,providers,[],tools);
  const controller=new AbortController();
  const run=()=>executeJob(job,material,{dataDir:dir,root:dir,tools,signal:controller.signal,changed(){},
    runClient:async(id,options)=>{
      assert.notEqual(id,'codex');
      assert.equal(options.nativeLead,false);
      calls.push(JSON.parse(options.prompt.split('任务数据（JSON）\n\n').at(-1)));
      return {text:JSON.stringify(steps[calls.length-1]??done)};
    }});
  return {job,dir,calls,run,preview,controller};
}
test('repair uses real feedback and independent acceptance requires current complete content',async t=>{
  const before='原稿'+'z'.repeat(6000);
  const {job,dir,calls,run,preview}=await prep(t,writing,[{tool:'write',text:before},{tool:'replace',find:'原稿',text:'修订'},done]);
  await run();
  assert.equal(preview.maxModelStages,4);
  assert.equal(job.status,'completed',job.error);
  assert.equal(calls[1].lastExecution.ok,false);
  assert.equal(calls[2].lastExecution.ok,true);
  assert.deepEqual(job.toolLog.map(l=>l.ok),[false,true,true]);
  const v=await outputDir(dir,job);
  assert.equal(await readFile(path.join(v,'result.txt'),'utf8'),'修订'+before.slice(2));
  assert.equal(await readFile(path.join(v,'../v1/result.txt'),'utf8'),before);
  let saved=false;
  const call=relayQueue({getJobs:()=>[job],dataDir:dir,save:async()=>{saved=true}});
  await assert.rejects(call({action:'inspect',id:'unknown'}));
  const {handle}=await call({action:'inspect',id:job.id});
  const pass={action:'review',handle,verdict:'pass',notes:'核验完成。'};
  const get=(name,offset)=>call({action:'artifact',name,offset,handle});
  await assert.rejects(call(pass),/实物/);
  await assert.rejects(get('../v1/result.txt'));
  const r=await get('result.txt');
  assert.equal(r.nextOffset,6000);
  await assert.rejects(call(pass),/实物/);
  await get('result.txt',6000);
  await call(pass);
  assert.equal(saved,true);
  await writeFile(path.join(v,'result.txt'),'changed');
  await assert.rejects(call(pass),/变化/);
});

test('early finish, extra fields, unknown commands and a fourth attempted mutation fail closed',async t=>{
  const {job,calls,dir,run}=await prep(t,writing,[done,{tool:'write',text:'修订',path:'../overreach'}, {tool:'exec',cmd:'echo'}, {tool:'write',text:'修订'}]);
  await run();
  assert.equal(job.status,'failed');
  assert.equal(job.result,'');
  assert.equal(calls.length,3);
  assert.deepEqual(job.toolFiles,[]);
  assert.deepEqual((await readdir(dir)).filter(n=>n!=='tool-results'),[]);
});
test('failed action after success cannot pass, repeated writes reuse the same version',async t=>{
  const w={tool:'write',text:'修订'};
  const {job,run}=await prep(t,writing,[w,w,{tool:'replace',find:'不存在',text:'x'},done]);
  await run();
  assert.equal(job.toolRound,1);
  assert.equal(job.toolCheck.ok,false);
  assert.equal(job.status,'failed');
  assert.equal(job.toolLog.length,3);
});
test('forbid unsupported commands, unsafe URLs and conflicting provider instructions',()=>{
  const fake={python:true,blender:true,git:true};
  for(const a of [{toolMode:'shell'},{toolMode:'github',material:'https://example.net/x'},
    {toolMode:'github',material:'https://github.com/g/repo/blob/main/../key.txt'},
    {localOnly:true},{lead:'codex'},{lead:'minimax',task:'不要用 MiniMax 撰写摘要'},
    {checks:{contains:'x',path:'y'}},{toolMode:'blender',checks:{count:41}},{toolMode:'python',material:'abc',checks:{count:-1}}]){
    assert.throws(()=>route({...writing,...a},providers,[],fake));
  }
  for(const lead of ['minimax','kimi-api','deepseek','stepfun','gemini-carbon','gemini-neon']){
    assert.deepEqual(route({...writing,lead},providers,[],fake).preview.recipients,[lead]);
  }
});
test('actual Python error is returned, then corrected in a new directory',{skip:!tools.python},async t=>{
  const input={task:'核算金额',toolMode:'python',checks:{count:1},material:'编号,金额\nX,0.1\nY,0.2'};
  const op=field=>({tool:'python',params:{metrics:[{op:'sum',field,as:'合计'}]}});
  const {job,dir,calls,run}=await prep(t,input,[op('错误列'),op('金额'),done]);
  await run();
  assert.equal(job.status,'completed',job.error);
  assert.equal(calls[1].lastExecution.ok,false);
  assert.equal(calls[2].latestVersion.result.outputRows,1);
  assert.equal(calls[2].history.length,2);
  assert.equal(calls[2].history[0].ok,false);
  assert.equal('attachedPreview' in calls[2],false);
  assert.match((await loadArtifact(dir,job,'result.csv')).toString(),/0\.3/);
});
test('GitHub request pinned to public file, produces a usable patch, no repo or credentials',{skip:!tools.git},async t=>{
  const original=globalThis.fetch;
  let count=0;
  globalThis.fetch=async(url,options)=>{
    count++;
    assert.equal(url,'https://raw.githubusercontent.com/acme/demo/main/doc/name.md');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,undefined);
    return new Response('hello\nworld\n');
  };
  t.after(()=>{globalThis.fetch=original});
  const {job,dir,run}=await prep(t,{task:'修改一行',toolMode:'github',material:'https://github.com/acme/demo/blob/main/doc/name.md'},
    [{tool:'replace',find:'hello',text:'Hello'},done]);
  await run();
  assert.equal(job.status,'completed',job.error);
  assert.equal(count,1);
  assert.match((await loadArtifact(dir,job,'change.patch')).toString(),/--- a\/doc\/name\.md\n\+\+\+ b\/doc\/name\.md\n.*\n-hello\n\+Hello/);
});
