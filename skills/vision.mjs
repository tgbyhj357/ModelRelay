import {readFile} from 'node:fs/promises';
import {kimiHome} from '../platform.mjs';
import path from 'node:path';
import https from 'node:https';

// A reasoning run can take longer than the default fetch response-header timeout.
function complete(key,body,signal){
  return new Promise((resolve,reject)=>{
    const req=https.request('https://api.moonshot.cn/v1/chat/completions',{method:'POST',
      signal:AbortSignal.any([signal,AbortSignal.timeout(720000)]),
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),Authorization:'Bearer '+key}},res=>{
      if(res.statusCode!==200){res.resume();reject(Error('Kimi 视觉请求失败（HTTP '+res.statusCode+'）。'));return}
      const chunks=[];let size=0;
      res.on('data',chunk=>{
        size+=chunk.length;
        if(size>4*1024*1024){res.destroy();reject(Error('Kimi 响应超过上限。'));return}
        chunks.push(chunk);
      });
      res.on('error',()=>reject(Error('接收 Kimi 结果时连接中断，费用待核。')));
      res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch{reject(Error('Kimi 返回格式无效。'))}});
    });
    req.on('error',e=>reject(Error('Kimi 连接中断，费用待核。'+String(e.code||''))));
    req.end(body);
  });
}

export async function kimiVision({prompt,images,signal,onUsage,onReasoningEffort,limit}) {
  const config=await readFile(path.join(kimiHome(),'config.toml'),'utf8').catch(()=>'');
  const block=config.split('[providers.moonshot-cn]')[1]?.split(/^\[/m)[0]||'';
  const key=block.match(/^api_key\s*=\s*"([^"]+)"/m)?.[1];
  if(!key||!/^base_url\s*=\s*"https:\/\/api\.moonshot\.cn\/v1"/m.test(block)) throw Error('需要工作台已配置的 Kimi 国内开放平台密钥。');
  const model='kimi-k3.1-pro';
  const content=await Promise.all(images.map(async file=>({type:'image_url',image_url:{url:'data:image/png;base64,'+(await readFile(file)).toString('base64')}})));
  content.push({type:'text',text:prompt});
  onReasoningEffort('max');
  const d=await complete(key,JSON.stringify({model,reasoning_effort:'max',max_tokens:limit,messages:[{role:'user',content}]}),signal);
  const u=d.usage, details=u?.prompt_tokens_details;
  if(u) onUsage({inputTokens:u.prompt_tokens,outputTokens:u.completion_tokens,cachedInputTokens:details?.cached_tokens??u.cached_tokens,
    cacheWriteTokens:details?.cache_write_tokens??u.cache_write_tokens,cacheWriteTtl:'5m',
    billingMode:'api',source:'Kimi API · 视觉',model:'moonshot-cn/'+(d.model||model),region:'cn',partial:false});
  if(d.choices?.[0]?.finish_reason==='length')throw Error('Kimi 用尽本次输出额度，未自动降低标准或重复扣费。');
  return {text:d.choices?.[0]?.message?.content};
}
