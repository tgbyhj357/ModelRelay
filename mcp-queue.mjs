// Narrow bridge to the existing workbench queue. No history/list/filesystem access.
import {createHash,randomBytes} from 'node:crypto';
import {normalizeTools,maxTurns,loadArtifact,confirmFiles,validateText,toolLeads} from './relay-tools.mjs';
import {quickPlan,readTask,requestedLead,excludedClients} from './routing.mjs';
import {makeJob} from './workflow.mjs';

const safeActions=new Set(['dedupe-lines','board-text-check']);
const providersAllowed=new Set(['deepseek','kimi-account','kimi-api','minimax','stepfun','claude','gemini-neon','gemini-carbon']);
const terminal=new Set(['completed','failed','cancelled']);
const digest=value=>createHash('sha256').update(value).digest('hex');
const ttl=600_000;
const maxPage=6000;
const validHandle=h=>typeof h==='string' && /^[a-f0-9]{48}$/.test(h);
export function route(input,providers,ledger,tools){
  if(input.localOnly!==undefined&&typeof input.localOnly!=='boolean')throw Error('本机模式参数无效。');
  const task=readTask({prompt:input.task,material:input.material});
  validateText(task.prompt+'\n'+task.material);
  const localOnly=input.localOnly===true||/((?:仅|只)(?:允许)?(?:限于?|限在|在|用)?本[地机]|(?:禁止|严禁|不要|不许|不可|不得|不能|不准|切勿|不允许|不)(?:外发|联网|上传|调用模型|发给模型)|local[ -]only|offline only|do not upload|do not send)/i.test(task.prompt);
  const options=input.toolMode===undefined?null:normalizeTools(input,task,tools);
  if(!options&&(input.checks!==undefined||input.lead!==undefined))throw Error('检查条件及工具主办只适用于工具任务。');
  if(options&&localOnly)throw Error('工具执行需要模型参与，不能用于禁止外发的任务。');
  const available=providers.filter(p=>p.available&&providersAllowed.has(p.id)&&(!options||toolLeads.includes(p.id)));
  if(options&&input.lead){
    const preferred=requestedLead(task.prompt);
    if(!available.some(p=>p.id===input.lead)||excludedClients(task.prompt).has(input.lead)||preferred&&preferred!==input.lead)
      throw Error('所选主办不可用或与任务文字冲突。');
  }
  const plan=quickPlan(options?{...task,toolMode:input.toolMode,toolLead:input.lead}:task,available,ledger);
  const local=plan.localAction;
  if(local&&!safeActions.has(local))throw Error('MCP 仅支持文本本机操作。文件和磁盘检查请使用工作台。');
  if(!local && localOnly)throw Error('此任务无法只用本机文本工具完成，未发送给模型。');
  if(!local && (!plan.lead||plan.lead==='codex'||plan.steps.some(s=>s.provider==='codex')))
    throw Error('未找到可用主办。Codex 由外层负责，不能在工作台中递归调用。');
  const reviewer=plan.reviewer==='codex'?'':plan.reviewer;
  if(options&&reviewer)throw Error('工具流程由发起对话的 Codex 验收，请勿另行指定顾问。');
  const body=local?{...task,localAction:local}:{...task,lead:plan.lead,reviewer,plan:{steps:plan.steps},quality:false,nativeLead:false};
  const job=makeJob(body,available);
  if(options){
    if(local||job.stages.some(s=>!toolLeads.includes(s.provider)))throw Error('工具任务需要可用的主办模型。');
    Object.assign(job,options,{kind:'tools',toolLog:[],toolFiles:[],toolCheck:null});
  }
  if(!local){
    job.taskType=plan.taskType;
    if(plan.recommendation)job.recommendation=plan.recommendation;
    if(job.stages.some(s=>!providersAllowed.has(s.provider)))throw Error('分工中含有不允许的模型。');
  }
  const stages=job.stages.map(({role,provider,title})=>({role,provider,title}));
  const recipients=[...new Set(stages.map(s=>s.provider).filter(id=>id!=='local'))];
  return {job,material:task.material,preview:{
    ...(options?{...options,maxTurns,scope:options.toolMode==='github'?'读取指定公开文件并生成本地补丁，不写入仓库。':'只写本次任务的独立输出目录。'}:{}),
    execution:options?'tools':local?'local':'models',stages,recipients,materialChars:task.material.length,
    maxModelStages:local?0:stages.length+(options?maxTurns-1:Number(!!reviewer)),
    reason:local?plan.reason:plan.recommendation?.reason||'按本机分工规则和可用客户端选择。',
    finalReview:'Codex 当前对话独立审核，不另起 GPT 调用。'
  }};
}

function summary(job,offset=0){
  const out={id:job.id,status:job.status,stages:job.stages.map(s=>{
    const m=s.meter;
    return {role:s.role,provider:s.provider,status:s.status,model:m?.model||s.model||undefined,
      effort:s.reasoningEffort,usage:m&&{state:m.state,inputTokens:m.inputTokens,outputTokens:m.outputTokens,
        amount:m.amount,currency:m.currency,kind:m.amountKind,partial:m.partial}};
  })};
  if(job.kind==='tools'){
    Object.assign(out,{toolMode:job.toolMode,toolLog:job.toolLog,toolCheck:job.toolCheck,checks:job.checks});
    if(job.status==='completed')Object.assign(out,{toolFiles:job.toolFiles,untrustedTask:job.prompt});
  }
  if(job.status==='completed'){
    const text=job.result||'';
    if(!Number.isSafeInteger(offset)||offset<0||offset>text.length)throw Error('结果偏移量超出范围。');
    let end=Math.min(text.length,offset+maxPage);
    if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    out.untrustedResult=text.slice(offset,end);
    out.offset=offset;out.nextOffset=end<text.length?end:null;
    out.review=job.codexReview || null;
    out.next=out.nextOffset!==null?'用 result 读取余下内容。':out.review?'复核记录已保存。':'按原要求和证据独立核查，调用 review 记录意见，向用户交付。';
    if(job.kind==='tools'&&!out.review&&out.nextOffset===null)out.next='用 artifact 按 name 读完 reviewRequired 文件，核对原要求、实物和检查证据。通过前必须读完。资料不足用 uncertain。';
  } else if(job.status==='failed'){
    out.error='工作台执行失败。请在工作台查看该阶段错误，勿自动重试。';
  } else if(!terminal.has(job.status))out.next='用同一 handle 调用 result 等待。不要新建任务。';
  return out;
}

export function relayQueue({getProviders,getJobs,ledger,enqueue,cancel,save,dataDir,tools,sources=new WeakMap(),now=Date.now}){
  const pending=new Map();
  const handoffs=new WeakMap(),viewed=new WeakMap();
  async function artifact(job,name,offset=0){
    const original=name==='input.txt'&&sources.has(job);
    if(job.kind!=='tools'||job.status!=='completed'||(!original&&!job.toolFiles.some(f=>f.name===name))||name==='scene.blend')
      throw Error('只能查看该工具任务的文本或预览图。');
    const data=original?Buffer.from(sources.get(job)):await loadArtifact(dataDir,job,name);
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('文件偏移量无效。');
    const progress=viewed.get(job)??new Map();
    viewed.set(job,progress);
    if(name==='preview.png'){
      if(offset!==0)throw Error('预览图无需分页。');
      progress.set(name,true);
      return {id:job.id,name,png:data.toString('base64')};
    }
    const text=data.toString('utf8');
    if(offset>text.length)throw Error('文件偏移量无效。');
    let end=Math.min(text.length,offset+maxPage);
    if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1]))end--;
    const seen=progress.get(name)??0;
    if(seen!==true&&offset<=seen)progress.set(name,end===text.length?true:Math.max(end,seen));
    return {id:job.id,name,untrustedText:text.slice(offset,end),nextOffset:end===text.length?null:end};
  }
  // Avoid accepting a verdict on a truncated draft. Re-read after a desk restart.
  const delivered=new WeakMap();
  function read(job,offset=0){
    const value=summary(job,offset);
    if(job.kind==='tools'&&!job.relayDigest&&job.status==='completed'){
      if(sources.has(job))value.toolFiles=[...job.toolFiles,{name:'input.txt',bytes:Buffer.byteLength(sources.get(job)),reviewRequired:true}];
      else if(job.hadReference)value.sourceNotice='服务已重启，原始输入未保留。请用用户另外提供的原文验收，缺少关键依据时使用 uncertain。';
    }
    if(job.status==='completed'){
      const seen=delivered.get(job)??0;
      if(offset<=seen)delivered.set(job,Math.max(seen,offset+value.untrustedResult.length));
    }
    return value;
  }
  function drop(key){
    const plan=pending.get(key);
    if(plan)clearTimeout(plan.timer);
    pending.delete(key);
  }
  return async function dispatch(input){
    const {action,handle}=input;
    if(action==='inspect'){
      const job=getJobs().find(j=>j.id===input.id&&j.kind==='tools'&&!j.relayDigest&&j.status==='completed');
      if(!job)throw Error('请提供网页或侧栏已完成工具任务的完整编号。');
      const ticket=randomBytes(24).toString('hex');
      handoffs.set(job,digest(ticket));
      viewed.delete(job);delivered.delete(job);
      return {...read(job),handle:ticket};
    }
    if(action==='plan'){
      if(pending.size>=24)throw Error('待提交的预览过多，请取消不用的预览。');
      const plan=route(input,getProviders(),ledger,tools);
      const ticket=randomBytes(24).toString('hex'), key=digest(ticket);
      const expires=now()+ttl;
      const timer=setTimeout(()=>drop(key),ttl);timer.unref();
      pending.set(key,{...plan,expires,timer});
      return {handle:ticket,expiresAt:new Date(expires).toISOString(),...plan.preview};
    }
    if(!validHandle(handle))throw Error('无效的任务凭据。');
    const key=digest(handle);
    const job=getJobs().find(j=>j.relayDigest===key||handoffs.get(j)===key);
    const plan=pending.get(key);
    if(plan&&plan.expires<=now()){drop(key);throw Error('预览已过期，请重新预览。')}
    if(action==='cancel'&&plan){drop(key);return {status:'cancelled'}}
    if(action==='run'&&plan){
      if(plan.preview.recipients.some(id=>!getProviders().some(p=>p.id===id&&p.available)))
        throw Error('预览中的模型已不可用，请重新预览。');
      // Enqueue synchronously before yielding. Concurrent retries return the same job.
      const task=plan.job;
      task.relayDigest=key;
      enqueue(task,plan.material);
      drop(key);
      return read(task);
    }
    if(!job)throw Error('任务未提交、已过期或已归档。请先核对工作台记录，不要自动重新计费。');
    if(action==='cancel'){
      if(!terminal.has(job.status))cancel(job);
      return {id:job.id,status:job.status,cancellationRequested:!terminal.has(job.status)};
    }
    if(action==='artifact')return artifact(job,input.name,input.offset);
    if(action==='review'){
      if(job.status!=='completed')throw Error('只能审核已完成的任务。');
      if(delivered.get(job)!==job.result.length)throw Error('请先从头用 result 按顺序读完工作台结果，再写复核意见。');
      if(!['pass','revise','uncertain'].includes(input.verdict)||typeof input.notes!=='string'||!input.notes.trim()||input.notes.length>1800)
        throw Error('请填写明确结论和不超过 1800 字的复核依据。');
      validateText(input.notes);
      if(job.kind==='tools'&&input.verdict==='pass'){
        if(!job.toolFiles?.length||sources.has(job)&&viewed.get(job)?.get('input.txt')!==true||job.toolFiles.some(f=>f.reviewRequired&&viewed.get(job)?.get(f.name)!==true))
          throw Error('通过前请用 artifact 读完所有标注 reviewRequired 的实物。');
        await confirmFiles(dataDir,job);
      }
      job.codexReview={verdict:input.verdict,notes:input.notes.trim(),at:new Date(now()).toISOString()};
      await save(job);
      return {id:job.id,review:job.codexReview};
    }
    if(action==='run'||action==='result')return read(job,input.offset??0);
    throw Error('不支持的工作台操作。');
  };
}
