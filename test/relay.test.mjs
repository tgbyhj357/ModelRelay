import test from 'node:test';
import assert from 'node:assert/strict';
import {relayQueue} from '../mcp-queue.mjs';

const models=['deepseek','minimax','kimi-api','codex','gemini-neon','gemini-carbon'];
function fixture(){
  const providers=models.map(id=>({id,name:id,available:true}));
  const jobs=[];
  let now=0;
  let saves=0;
  const call=relayQueue({getProviders:()=>providers,getJobs:()=>jobs,ledger:[],now:()=>now,
    enqueue:job=>jobs.push(job),cancel:job=>{job.status='cancelled'},save:async()=>saves++});
  return {call,jobs,providers,advance:()=>now+=600001,saves:()=>saves};
}
const local={action:'plan',task:'按行去重',material:'A\nB\nA',localOnly:true};

test('local preview is free, private and one ticket creates a single job',async()=>{
  const {jobs,call}=fixture();
  const {handle,recipients,maxModelStages,execution}=await call(local);
  assert.deepEqual(recipients,[]);
  assert.equal(execution,'local');
  assert.equal(maxModelStages,0);
  assert.equal(jobs.length,0);
  const runs=await Promise.all([1,2,3].map(()=>call({action:'run',handle})));
  assert.equal(jobs.length,1);
  assert.ok(runs.every(r=>r.id===jobs[0].id));
  assert.ok(!JSON.stringify(jobs).includes(handle));
  await assert.rejects(call({action:'result',handle:jobs[0].id}));
  await assert.rejects(call({action:'result',handle:'a'.repeat(48)}));
  await assert.rejects(call({action:'review',handle,verdict:'pass',notes:'too soon'}),/已完成/);
  assert.equal((await call({action:'cancel',handle})).status,'cancelled');
  assert.equal((await call({action:'run',handle})).status,'cancelled');
  assert.equal(jobs.length,1);
});

test('mixed work uses the desk routing rules, no nested Codex, no tools or silent reroute',async()=>{
  const {call,providers,jobs}=fixture();
  const plan=await call({action:'plan',task:'请分工提取事实，再起草一份工作总结，GPT 复核。'});
  assert.deepEqual(plan.recipients,['deepseek','minimax']);
  assert.equal(plan.maxModelStages,2);
  assert.equal(jobs.length,0);
  providers[0].available=false;
  await assert.rejects(call({action:'run',handle:plan.handle}),/不可用/);
  assert.equal(jobs.length,0);
  providers[0].available=true;
  await call({action:'run',handle:plan.handle});
  assert.equal(jobs[0].nativeLead,false);
  assert.ok(!jobs[0].trial&&!jobs[0].quality);
  const second=await call({action:'plan',task:'对比分析两份材料的差异。'});
  assert.deepEqual(second.recipients,['kimi-api']);
  assert.ok(!second.stages.some(s=>s.provider==='codex'));
});

test('no forwarding of offline requests, credentials, disk actions or mismatched tickets',async()=>{
  const {call,jobs,advance}=fixture();
  for(const args of [{task:'统计 C 盘剩余空间'},{task:'仅本机起草总结'},{task:'分析',localOnly:true},
    {task:'分析',localOnly:'false'},{task:'分析',material:'password=synthetic-secret'},
    {task:'展板图幅页数',material:'C:\\test.pdf'}])
    await assert.rejects(call({action:'plan',...args}));
  const {handle}=await call(local);
  advance();
  await assert.rejects(call({action:'run',handle}),/过期/);
  const p=await call(local);
  await call({action:'cancel',handle:p.handle});
  await assert.rejects(call({action:'run',handle:p.handle}));
  assert.equal(jobs.length,0);
});

test('failed drafts stay private, paged results require full retrieval, independent review saves separately',async()=>{
  const {jobs,call,saves}=fixture();
  const {handle}=await call(local);
  await call({action:'run',handle});
  const result='a'.repeat(5999)+'🚀'+'b'.repeat(6500);
  Object.assign(jobs[0],{status:'failed',result,error:'private error'});
  const read=offset=>call({action:'result',handle,offset});
  const review={action:'review',handle,verdict:'revise',notes:'缺少编号。'};
  assert.ok(!JSON.stringify(await read(0)).includes('private error'));
  assert.ok(!('untrustedResult' in await read(0)));
  await assert.rejects(call(review));
  jobs[0].status='completed';
  const first=await read(0);
  assert.equal(first.nextOffset,5999);
  await read(12000);
  await assert.rejects(call(review),/读完/);
  const next=await read(first.nextOffset);
  const end=await read(next.nextOffset);
  assert.equal(end.nextOffset,null);
  assert.equal(first.untrustedResult+next.untrustedResult+end.untrustedResult,result);
  await assert.rejects(call({...review,notes:'   '}));
  await assert.rejects(call({...review,verdict:'yes'}));
  await assert.rejects(call({...review,notes:'api_key=synthetic_test'}));
  await call(review);
  assert.equal(saves(),1);
  assert.equal(jobs[0].result,result);
  assert.equal(jobs[0].codexReview.verdict,'revise');
  assert.equal(jobs[0].rating,undefined);
});

test('local-only phrasing and multiple exclusions are enforced before dispatch',async()=>{
  const {call}=fixture();
  await assert.rejects(call({action:'plan',task:'仅在本地处理这份摘要。'}),/本机/);
  const a=await call({action:'plan',task:'不要用 Kimi 和 MiniMax 撰写公告。'});
  assert.deepEqual(a.recipients,['deepseek']);
  const b=await call({action:'plan',task:'请用 Kimi 做摘要，然后让 GPT 审核。'});
  assert.deepEqual(b.recipients,['kimi-api']);
});
