import test from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {createDesk} from '../server.mjs';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('Codex-compatible stdio to desk: authentication, automatic assignment, reconnect and review',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'relay-mcp-'));
  const calls=[];
  const desk=await createDesk({
    dataDir,
    detect:async()=>['deepseek','minimax','codex'].map(id=>({id,name:id,available:true})),
    run:async(id,options)=>{
      calls.push([id,options.nativeLead]);
      if(options.prompt.includes('本机工具执行者')){
        const msg=JSON.parse(options.prompt.split('任务数据（JSON）\n\n').at(-1));
        const op=msg.round===1?{tool:'write',text:'Book'}:
          !msg.lastExecution.ok?{tool:'replace',find:'Book',text:'Book 01'}:{tool:'finish',answer:'Book 01',evidence:'期望编号 01，与实际内容相符。'};
        return {text:JSON.stringify(op)};
      }
      return {text:id==='deepseek'?'A=12, B=8':'A+B=20'};
    }
  });
  const clients=new Set();
  t.after(async()=>{
    for(const c of clients)await c.close();
    await desk.close();
    await rm(dataDir,{recursive:true,force:true,maxRetries:4});
  });
  desk.server.listen(0,'127.0.0.1');
  await once(desk.server,'listening');
  const port=String(desk.server.address().port);
  const base='http://127.0.0.1:'+port;
  const token=(await (await fetch(base)).text()).match(/name="desk-token" content="([a-f0-9]{64})"/)[1];
  for(const headers of [{origin:base},{'x-desk-token':token},{origin:'https://example.invalid','x-desk-token':token}]){
    const res=await fetch(base+'/api/relay',{method:'POST',headers:{...headers,'content-type':'application/json'},body:'{}'});
    assert.equal(res.status,403);
  }
  async function connect(){
    const c=new Client({name:'relay-check',version:'1'});
    clients.add(c);
    await c.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./index.mjs',import.meta.url))],
      env:{MODELRELAY_PORT:port,MODELRELAY_MCP_NO_START:'1'}}));
    const {tools}=await c.listTools();
    assert.deepEqual(tools.map(s=>s.name).sort(),['artifact','cancel','inspect','plan','result','review','run']);
    return c;
  }
  let client=await connect();
  const call=async(name,args)=>{
    const value=await client.callTool({name,arguments:args});
    assert.ok(!value.isError,value.content[0].text);
    return JSON.parse(value.content[0].text);
  };
  const task='分工提取事实，再起草工作总结。GPT 复核。';
  const invalid=await client.callTool({name:'plan',arguments:{task,path:'example.txt'}});
  assert.equal(invalid.isError,true);
  const {handle,recipients}=await call('plan',{task,material:'A=12, B=8'});
  assert.deepEqual(recipients,['deepseek','minimax']);
  assert.equal(calls.length,0);
  const output=await call('run',{handle,waitSeconds:5});
  assert.equal(output.status,'completed');
  assert.equal(output.untrustedResult,'A+B=20');
  assert.equal(output.workbench,base+'/#job='+output.id);
  await client.close();
  clients.delete(client);
  client=await connect();
  assert.equal((await call('run',{handle})).id,output.id);
  const review={handle,verdict:'pass',notes:'12 + 8 = 20'};
  await call('review',review);
  assert.equal((await call('result',{handle})).review.notes,review.notes);
  const saved=await readFile(join(dataDir,'history.json'),'utf8');
  assert.equal(saved.includes(handle),false);
  assert.equal(JSON.parse(saved).jobs[0].codexReview.notes,review.notes);
  const local=await call('plan',{task:'按行去重',material:'A\nB\nA',localOnly:true});
  assert.equal((await call('run',{handle:local.handle})).untrustedResult,'A\nB');
  const preview=await call('plan',{task:'按行去重',material:'Q\nQ',localOnly:true});
  assert.equal((await call('cancel',{handle:preview.handle})).status,'cancelled');
  assert.deepEqual(calls,[['deepseek',false],['minimax',false]]);
  const body={prompt:'编写通知',material:'Book 01',toolMode:'files',checks:{contains:'01'}};
  const page=await fetch(base+'/api/tools/jobs',{method:'POST',headers:{origin:base,'x-desk-token':token,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal(page.status,202);
  const {id}=await page.json();
  let handoff;
  for(let i=0;i<80;i++){
    const answer=await client.callTool({name:'inspect',arguments:{id}});
    if(!answer.isError){handoff=JSON.parse(answer.content[0].text);break}
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.ok(handoff?.handle);
  assert.deepEqual(handoff.toolLog.map(s=>s.ok),[false,true,true]);
  const ticket={handle:handoff.handle};
  const vote={...review,...ticket,notes:'已对照编号与实际交付物'};
  assert.equal((await client.callTool({name:'review',arguments:vote})).isError,true);
  const file=await call('artifact',{...ticket,name:'result.txt'});
  assert.equal(file.untrustedText,'Book 01');
  assert.equal((await client.callTool({name:'review',arguments:vote})).isError,true);
  assert.equal((await call('artifact',{...ticket,name:'input.txt'})).untrustedText,'Book 01');
  await call('review',vote);
  assert.equal((await call('result',ticket)).review.notes,vote.notes);
  assert.equal(calls.length,5);
  const toolPlan=await call('plan',{task:body.prompt,toolMode:body.toolMode,checks:body.checks});
  assert.equal(toolPlan.execution,'tools');
  assert.equal(toolPlan.maxModelStages,4);
  await call('cancel',{handle:toolPlan.handle});
});
