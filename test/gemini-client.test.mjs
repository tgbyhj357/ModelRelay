import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {accountEnv,accountOnly,quotaFrom,exchange,geminiModels} from '../gemini-client.mjs';
import {updateMeter,summarizeBilling} from '../billing.mjs';
import {skillJob} from '../skills/pipeline.mjs';
import {ranking,observe} from '../learning.mjs';

const providers=Object.keys(geminiModels).map(id=>({id,available:true}));
const neon=geminiModels['gemini-neon'];
const carbon=geminiModels['gemini-carbon'];
const usage={inputTokens:123,outputTokens:42,thoughtTokens:22,cachedReadTokens:10,cachedWriteTokens:0,totalTokens:165};

test('only account mode, fail closed for API/credits/ADC',()=>{
  const keys=['GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_APPLICATION_CREDENTIALS','AGY_ADC_AUTH','OPENAI_API_KEY','google_cloud_quota_project','STEP_API_KEY','NODE_OPTIONS'];
  assert.deepEqual(accountEnv({Path:'bin',...Object.fromEntries(keys.map(k=>[k,'dummy']))}),{Path:'bin'});
  accountOnly({useG1Credits:false,modelProvider:''});
  for(const settings of [{modelProvider:'gemini'},{useG1Credits:true},{userSettings:{enableAdc:true}},{settings:{enableADC:true}}])
    assert.throws(()=>accountOnly(settings));
});

test('quota uses Gemini only and never exports identity or diagnostic text',()=>{
  const status={command:{data:{groups:[{buckets:[{id:'3p-5h',remaining_fraction:1},
    {id:'gemini-weekly',remaining_fraction:0.72,description:'private'},{id:'gemini-5h',remaining_fraction:0}]}]}}};
  assert.deepEqual(quotaFrom(status),{weekly:72,fiveHour:0});
  assert.throws(()=>quotaFrom({}));
});

function fake(spec,mode='ok'){
  const child=Object.assign(new EventEmitter(),{exitCode:null,stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}});
  const seen=[];
  const opts=(model,effort)=>[{id:'model',currentValue:model,options:[{value:spec.model}]},{id:'thought_level',currentValue:effort}];
  const send=message=>child.stdout.write(JSON.stringify(message)+'\n');
  const update=update=>send({method:'session/update',params:{sessionId:'s',update}});
  child.stdin.on('data',data=>queueMicrotask(()=>{
    const {id,method,params}=JSON.parse(data);
    if(!method)return;
    seen.push({method,params});
    if(mode==='stall')return;
    if(id===1)send({id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:mode!=='text only'}}}});
    if(id===2)send({id,result:{sessionId:'s',configOptions:opts(spec.model,'medium')}});
    if(id===3)send({id,result:{configOptions:opts(mode==='mismatch'?'other':spec.model,'medium')}});
    if(id===4)send({id,result:{configOptions:opts(spec.model,mode==='downgrade'?'low':spec.effort)}});
    if(id===5){
      if(mode==='tool')return update({sessionUpdate:'tool_call'});
      if(mode==='error')return send({id,error:{code:1,message:'private diagnostic'}});
      if(mode==='switched')return update({sessionUpdate:'config_option_update',configOptions:opts('other',spec.effort)});
      update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'not a response'}});
      for(const text of ['Blue',' red'])update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
      send({id,result:{stopReason:'end_turn',usage}});
    }
  }));
  const ctrl=new AbortController();
  const response=exchange(child,{cwd:process.cwd(),spec,signal:ctrl.signal,prompt:[{type:'text',text:'colors'},{type:'image',mimeType:'image/png',data:'AA=='}]});
  return {seen,response,ctrl,child};
}

for(const spec of [neon,carbon])test(spec.name+' confirms effort, supports images and counts subscription tokens once',async()=>{
  const {seen,response}=fake(spec);
  const answer=await response;
  assert.equal(answer.text,'Blue red');
  assert.deepEqual(seen[1].params.mcpServers,[]);
  assert.equal(seen[2].params.value,spec.model);
  assert.equal(seen[3].params.value,spec.effort);
  assert.equal(seen[4].params.prompt[1].type,'image');
  assert.equal(answer.usage.inputTokens,123);
  assert.equal(answer.usage.outputTokens,42);
  const stage={provider:'gemini-'+spec.model.split('-').at(-1),role:'lead',status:'completed'};
  stage.meter=updateMeter(stage,answer.usage);
  assert.equal(stage.meter.state,'subscription');
  assert.equal(stage.meter.amount,null);
  const job={id:'a',kind:'task',taskType:'write',prompt:'请起草一封邀请函',status:'completed',result:answer.text,stages:[stage]};
  const summary=summarizeBilling([job],[],0);
  assert.equal(summary.groups[0].subscriptions,1);
  const ledger=[];observe(ledger,job);
  const row=ranking(ledger,'write',new Set([stage.provider])).find(r=>r.provider===stage.provider);
  assert.equal(row.n,1);
});

test('no prompt if the model, reasoning level or required capability is unavailable',async()=>{
  for(const mode of ['mismatch','downgrade','text only']){
    const {seen,response}=fake(neon,mode);
    await assert.rejects(response);
    assert.ok(!seen.some(r=>r.method==='session/prompt'));
  }
});
test('stop on tools, model switches, transport errors or cancellation',async()=>{
  for(const mode of ['tool','switched','error','stall']){
    const {response,ctrl,child}=fake(carbon,mode);
    if(mode==='stall')ctrl.abort();
    await assert.rejects(response,e=>!e.message.includes('private diagnostic'));
    assert.equal(child.killed,true);
  }
});
test('board review respects exclusions and supports each Gemini account entry',()=>{
  const body={skill:'vision',images:['iVBORw0KGgo=','iVBORw0KGgo='],boardReview:true};
  for(const {id:lead} of providers){
    assert.equal(skillJob({...body,lead},providers).taskType,'boards');
    assert.throws(()=>skillJob({...body,lead,prompt:'不要用 Gemini'},providers));
    assert.throws(()=>skillJob({...body,lead,prompt:lead==='gemini-neon'?'只用 Carbon 看图':'只用 Neon 看图'},providers));
  }
});
