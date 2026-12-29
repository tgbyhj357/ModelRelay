// Only compact per-task observations survive job archival. No prompts, drafts or materials.
export const labels={write:'写作与交付',analysis:'分析与核对',code:'代码与调试',layout:'排版与展板',translate:'翻译',extract:'摘要与提取',bulk:'批量初读',general:'一般问答','tool-files':'工具 · 文本编辑','tool-blender':'工具 · Blender 建模','tool-python':'工具 · 表格核算','tool-github':'工具 · GitHub 补丁',vision:'图片问答',boards:'展板联审',live2d:'Live2D 分层'};
const defaults={'gemini-neon':'gemini-4-neon','gemini-carbon':'gemini-4-carbon','kimi-api':'kimi-k3.1-pro',minimax:'minimax-m4',deepseek:'deepseek-flash',stepfun:'step-5'};
const names={'gemini-neon':'Gemini Neon','gemini-carbon':'Gemini Carbon','kimi-api':'Kimi',minimax:'MiniMax',deepseek:'DeepSeek',stepfun:'Step 5'};
const mean=a=>a.length?a.reduce((s,n)=>s+n,0)/a.length:null;
const eligibleJob=j=>['task','routed','skill','tools'].includes(j.kind)&&!/(?:连通|连接|接口|计量|冒烟)(?:性|验证|检查|复测|测试|示例)|模拟(?:排班|对账|数据)|[（(【\[]模拟|合成数据|^示例|^\s*(?:仅|只)(?:返回|回复)|smoke test/i.test(j.prompt);
export function category(prompt,skill,bulk=false){
  if(skill==='vision'||skill==='live2d')return skill;
  if(bulk)return 'bulk';
  if(/代码|编程|调试|函数|脚本|报错|bug\b|python|javascript|typescript|sql\b/i.test(prompt))return 'code';
  if(/排版|展板|版式|board\s*[123]|海报/i.test(prompt))return 'layout';
  if(/翻译|译为|译成|中译|英译|translate/i.test(prompt))return 'translate';
  if(/撰写|文案|起草|通知|邮件|润色|改写|报告|写一|写出|成稿|写作|写个|策划/.test(prompt))return 'write';
  if(/分析|核算|核对|对照|对比|判断|复核|调研|比较|推理|审核|评估|审查|方案|研究/.test(prompt))return 'analysis';
  if(/提取|抽取|初读|摘要|整理|分类|归类|总结|提纲|归纳|摘录/.test(prompt))return 'extract';
  return 'general';
}
export function pool(type){
  if(type?.startsWith('tool-'))return ['minimax','kimi-api','deepseek','stepfun','gemini-neon','gemini-carbon'];
  if(type==='live2d')return ['kimi-api'];
  if(type==='vision'||type==='boards')return ['kimi-api','minimax','gemini-neon','gemini-carbon'];
  return [...(['bulk','extract'].includes(type)?['deepseek']:[]),'kimi-api','minimax','stepfun','gemini-neon','gemini-carbon'];
}
function modelId(s){
  const m=String(s.meter?.model||s.receipt?.model||s.model||defaults[s.provider]).toLowerCase();
  return m.replace(/^(moonshot-cn|deepseek-official)\//,'');
}
function charge(s){
  const m=s.meter;
  if(!m||m.partial)return null;
  const n=m.state==='priced'&&m.currency==='CNY'?m.amount:m.estimateRange?.maxCny;
  return Number.isFinite(n)&&n>=0?n:null;
}
export function rateable(j){
  return eligibleJob(j)&&!j.resumedBy&&['completed','failed'].includes(j.status)&&!!j.result&&
    j.stages.some(s=>s.role==='lead'&&pool(j.taskType||category(j.prompt,j.skill)).includes(s.provider)&&s.status==='completed');
}
export function dueForSample(plan,body,ledger,lastTrial){
  if(!plan?.trial||body.material?.trim()||body.prompt.length>1200||body.models?.minimax||
    !eligibleJob({kind:'routed',prompt:body.prompt})||Date.now()-lastTrial<86400000)return false;
  const counts=[plan.lead,plan.trial].map(p=>ledger.filter(r=>r.type===plan.taskType&&r.provider===p&&
    r.model===defaults[p]&&Number.isFinite(r.quality)).length);
  return Math.min(...counts)<3;
}
function assessment(job,side,prior){
  const feedback=side?'':job.feedback;
  const rounds=job.delivery?.rounds||[];
  const paired=!!job.comparison?.items?.length;
  const round=side?job.comparison:paired?rounds[0]:rounds.at(-1);
  const revised=!side&&(job.kind==='tools'
    ?job.toolLog.some((entry,i)=>!entry.ok||i>0&&entry.tool!=='finish')
    :job.stages.some(s=>s.role==='revision')||job.reviewOnly||prior?.revised);
  const hardFail=round?.unmatched>0||round?.inspected?.items?.some(t=>!t.pass);
  const judged=round?.items?.length&&!round.items.some(t=>t.verdict==='UNCERTAIN');
  const reject=hardFail||judged&&(round.items.some(t=>t.verdict==='REVISE')||round.issues?.length);
  let quality=null,source='未验收';
  if(feedback){
    quality={adopt:100,edit:60,reject:0}[feedback];source='用户';
  }else if(job.kind==='tools'&&['pass','revise'].includes(job.codexReview?.verdict)){
    quality=job.codexReview.verdict==='pass'?100:0;source='Codex 复核';
  }else if(paired){
    // Both models get one attempt for paired evidence. A subsequent repair is still billed.
    quality=reject?0:judged?100:null;source='对照';
  }else if(!side&&job.accepted&&job.status==='completed'){
    quality=100;source='验收';
  }else if(reject||(side?job.comparison?.invalidDraft:job.invalidDraft)){
    quality=0;source=side?'对照':'验收';
  }
  return {quality,source,revised:!!revised,first:quality===null?null:quality===100&&!revised?100:0};
}
export function observe(ledger,j){
  if(!eligibleJob(j)||!['completed','failed'].includes(j.status))return;
  const root=j.learningRoot||ledger.find(r=>r.job===j.continuedFrom)?.root||j.continuedFrom||j.id;
  const type=j.taskType||category(j.prompt,j.skill);
  for(const side of [false,true]){
    const stage=j.stages.find(s=>s.role===(side?'challenger':'lead'));
    if(!stage||!Object.hasOwn(defaults,stage.provider)||!['completed','failed'].includes(stage.status))continue;
    const i=ledger.findIndex(r=>r.root===root&&r.side===side);
    const old=ledger[i];
    if(old&&old.job!==j.id&&j.resumedBy)continue;
    const prior=old?.job!==j.id?old:null;
    const stages=[stage,...(side?[]:j.stages.filter(s=>s.role==='revision'&&s.provider===stage.provider))]
      .filter(s=>!s.reusedFrom&&['failed','completed'].includes(s.status));
    const sum=fn=>{
      const a=stages.map(fn);
      if(!a.length&&!previous)return null;
      return a.every(n=>Number.isFinite(n)&&n>=0)?a.reduce((s,n)=>s+n,0):null;
    };
    const plus=(a,b)=>a===null||b===null?null:a+(b??0);
    const previous=prior?{cost:prior.cost,ms:prior.ms,errors:prior.errors,revised:prior.revised,model:prior.model}:old?.base||null;
    const entry={root,job:j.id,type,side,at:j.finishedAt||j.createdAt,provider:stage.provider,
      model:stage.reusedFrom&&previous?previous.model:modelId(stage),base:previous,
      cost:plus(sum(charge),previous?.cost),ms:plus(sum(s=>Date.parse(s.finishedAt)-Date.parse(s.startedAt)),previous?.ms),
      errors:(previous?.errors||0)+Number(stages.some(s=>s.status==='failed')||j.kind==='tools'&&j.status==='failed'),
      ...assessment(j,side,previous)};
    if(i<0)ledger.push(entry);else ledger[i]=entry;
  }
  if(ledger.length>2000)ledger.splice(0,ledger.length-2000);
}
export function ranking(ledger,type,available,models={}){
  const rows=pool(type).map(provider=>{
    const model=String(models?.[provider]||defaults[provider]).toLowerCase();
    const samples=ledger.filter(x=>x.type===type&&x.provider===provider&&x.model===model)
      .sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,30);
    const rated=samples.filter(x=>Number.isFinite(x.quality));
    const avg=key=>rated.every(x=>Number.isFinite(x[key]))?mean(rated.map(x=>x[key])):null;
    const quality=avg('quality'),first=avg('first');
    const stability=mean(samples.map(x=>x.errors?0:100));
    const online=available.has(provider);
    const status=!online?'未就绪':rated.length<3?'积累中':quality<80?'质量偏低':stability<70?'稳定性偏低':'可优选';
    return {provider,model,online,status,n:samples.length,rated:rated.length,human:rated.filter(x=>x.source==='用户').length,
      trials:rated.filter(x=>x.source==='对照').length,quality,first,stability,cost:avg('cost'),ms:avg('ms'),score:null};
  });
  const comparable=rows.filter(r=>r.online&&r.rated>=3);
  const dimensions=[['cost',25],['ms',5]].filter(([k])=>comparable.every(r=>r[k]!==null));
  for(const r of comparable){
    let points=45*r.quality+20*r.first+5*r.stability,weight=70;
    for(const [k,w] of dimensions){
      const best=Math.min(...comparable.map(t=>t[k]));
      points+=100*w*(r[k]===best?1:best/r[k]);weight+=w;
    }
    r.score=Math.round(points/weight*10)/10;
  }
  return rows.sort((a,b)=>Number(b.status==='可优选')-Number(a.status==='可优选')||(b.score??-1)-(a.score??-1)||b.rated-a.rated||b.n-a.n);
}
export function choose(ledger,type,available,initial,models={}){
  const rows=ranking(ledger,type,available,models);
  const base=rows.find(r=>r.provider===initial),best=rows.find(r=>r.status==='可优选');
  const enough=base&&base.rated>=3&&rows.filter(r=>r.online&&r.rated>=3).length>=2;
  const change=!!(enough&&best&&best!==base&&(base.status!=='可优选'||best.score>=base.score+3));
  const lead=change?best.provider:initial;
  const reason=change?names[best.provider]+' '+best.score+' 分（'+best.rated+' 次评定），'+names[initial]+' '+base.score+' 分（'+base.rated+' 次，'+base.status+'），自动改选。':
    !enough?'同类可比成绩不足，沿用原分工。':!best?'候选均未达优选线，请人工核对。':
    best===base?names[initial]+' 以 '+base.score+' 分领先或并列，保留主办。':'差距不足 3 分，保留原分工。';
  return {type,initial,lead,change,reason:labels[type]+' · '+reason,
    challenger:rows.filter(r=>r.online&&r.provider!==lead&&['minimax','kimi-api'].includes(r.provider)).sort((a,b)=>a.rated-b.rated)[0]?.provider};
}
export function report(ledger,providers){
  const online=new Set(providers.filter(p=>p.available).map(p=>p.id));
  const vision=['kimi-api','minimax','gemini-neon','gemini-carbon'].find(id=>online.has(id));
  return {groups:Object.entries(labels).map(([type,title])=>({type,title,rows:ranking(ledger,type,online)})),
    vision:vision?choose(ledger,'vision',online,vision).lead:'',
    boards:vision?choose(ledger,'boards',online,vision).lead:''};
}
