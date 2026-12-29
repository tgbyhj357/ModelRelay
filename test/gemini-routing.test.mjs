import {test} from 'node:test';
import assert from 'node:assert/strict';
import {quickPlan, listCandidates, excludedClients, parseSuggestedPlan} from '../routing.mjs';
import {makeJob, makePlanningJob} from '../workflow.mjs';

const clients=(...ids)=>ids.map(id=>({id,name:id,available:true}));
const neon='gemini-neon', carbon='gemini-carbon';
const domestic=clients('deepseek','kimi-api','minimax','codex','stepfun');
const all=[...domestic,...clients(neon,carbon)];
const plan=(prompt,providers=all)=>quickPlan({prompt},providers,[]);
const submit=(prompt,providers=all)=>{
  const p=plan(prompt,providers);
  return makeJob({prompt,plan:{steps:p.steps},lead:p.lead,reviewer:p.reviewer,quality:p.quality},providers);
};

test('Gemini role names and pinned aliases survive execution validation',()=>{
  for (const [name,id] of [['Gemini',neon],['Gemini 4',neon],['Neon',neon],['gemini-4-neon',neon],['Gemini 4 Carbon',carbon],['carbon',carbon],['Gemini-Carbon',carbon]]) {
    assert.equal(plan('主办交给 '+name+'，起草通知').lead,id);
    assert.deepEqual(submit('只用 '+name+' 按行去重').stages.map(s=>s.provider),[id]);
    assert.deepEqual(submit('仅使用 '+name+' 总结材料').stages.map(s=>s.provider),[id]);
    assert.equal(plan('MiniMax 主办，'+name+' 做顾问').reviewer,id);
    assert.equal(plan('Kimi 主办，复核交给 '+name).reviewer,id);
    assert.equal(plan('请 '+name+' 评审').reviewer,id);
  }
  assert.equal(plan('让 Neon 编程，Carbon 复审').lead,neon);
  assert.equal(plan('只让 Carbon 复核，MiniMax 成稿').reviewer,carbon);
});

test('Gemini workers and reviewer keep the requested assignment order',()=>{
  const prompt='DeepSeek 提取数据，Gemini 4 Neon 分析，MiniMax 成稿，Carbon 复核';
  assert.deepEqual(submit(prompt).stages.map(s=>s.provider),['deepseek',neon,'minimax',carbon]);
  assert.deepEqual(submit('用 Neon 做初读，Kimi 分析数据，Carbon 复核').stages.map(s=>s.provider),[neon,'kimi-api',carbon]);
  assert.deepEqual(submit('Neon 负责调试，Kimi 主办，Carbon 把关').stages.map(s=>s.provider),[neon,'kimi-api',carbon]);
});

test('ordinary keywords and English element names keep existing defaults',()=>{
  for(const prompt of ['撰写一份报告','请用 carbon emissions 作标题写报告','请用 Neon lights 作标题写报告']){
    const p=plan(prompt);
    assert.equal(p.lead,'minimax');
    assert.equal(p.reviewer,'codex');
  }
  assert.equal(plan('对比 carbon dioxide 和 neon 的性质').lead,'kimi-api');
  assert.equal(plan('从大量材料批量提取数据').lead,'deepseek');
  assert.equal(plan('分析材料',clients(neon,carbon)).lead,neon);
  assert.equal(plan('写报告',clients(carbon)).lead,carbon);
});

test('explicit exclusions cannot be bypassed via edited stages',()=>{
  for (const text of ['不要用Gemini','禁止使用 Gemini 4','不要用 Neon 和 Carbon']) {
    assert.deepEqual([...excludedClients(text)].sort(),[carbon,neon]);
    assert.throws(()=>plan(text+'，写一份报告',clients(carbon,neon)),/配置/);
    assert.throws(()=>makeJob({prompt:text,lead:'minimax',reviewer:carbon},all),/排除/);
    assert.throws(()=>makeJob({prompt:text,lead:neon},all),/排除/);
  }
  assert.equal(plan('不使用 Gemini 4 Neon，撰写报告',clients(neon,carbon)).lead,carbon);
  assert.equal(plan('不要用Carbon，撰写报告',clients(neon,carbon)).lead,neon);
  assert.throws(()=>makeJob({prompt:'仅用 Neon',lead:neon,reviewer:'codex'},all),/单个模型/);
  assert.throws(()=>makeJob({prompt:'交给 Carbon 处理',lead:neon},all),/Carbon/);
  assert.throws(()=>makeJob({prompt:'请 Gemini 复核',lead:'minimax',reviewer:'codex'},all),/复核/);
});

test('unavailable named Gemini and restricted paid planning fail before dispatch',()=>{
  for(const prompt of ['让 Neon 主办','请 Carbon 当顾问','Neon 提取数据，Kimi 主办']){
    assert.throws(()=>plan(prompt,domestic),/Gemini.*尚未就绪/);
    assert.throws(()=>makePlanningJob({prompt},domestic),/Gemini.*尚未就绪/);
  }
  assert.throws(()=>makePlanningJob({prompt:'只用 Gemini 4 Carbon 分析材料'},all),/DeepSeek/);
  const candidates=listCandidates(all);
  const raw=JSON.stringify({lead:carbon,reviewer:'',steps:[{title:'draft',provider:neon,instruction:'Write'}]});
  const p=parseSuggestedPlan(raw,candidates,'请起草一份通知');
  assert.equal(p.lead,'minimax');
  assert.deepEqual(p.steps,[]);
});
