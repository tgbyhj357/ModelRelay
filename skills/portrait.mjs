import path from 'node:path';
import {writeFile,readFile} from 'node:fs/promises';
import {artifactDir} from './pipeline.mjs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const {createCanvas,ImageData}=require('@napi-rs/canvas');
const {PNG}=require('pngjs');
const fields=['head','browL','browR','eyeL','eyeR','mouth','earL','earR','pivot'];
const spec='1254×1254 像素，左上原点，L/R 按画面。分离含发丝与下巴的头、两眉、两眼含睫毛、嘴、两耳坠含耳钉。其余为身体和颈部。头部外轮廓可绕透明区到画布顶边及两侧，仅下颌和颈交界要精确。转轴在下巴近颈部。';
const rules='仅返回所要求字段。pivot 是 [x,y] 数组。其余值必须是闭合 SVG 路径字符串，形如 M10 1 Q13 2 15 10 L8 9 Z。只用大写 M L Q C Z，每段显式写一个命令，坐标用绝对像素整数，范围0-1254，禁止矩形框。眉眼嘴和耳坠要用 Q 或 C 贴边曲线。';
function prepare(raw){
  const b=Buffer.from(raw,'base64');
  if(b.length<33||b.readUInt32BE(12)!==0x49484452)throw Error('PNG 无效。');
  const w=b.readUInt32BE(16),h=b.readUInt32BE(20);
  if(w<300||h<300||w>4096||h>4096||w*h>12582912)throw Error('宽高应在 300–4096 像素，合计不超过 1200 万像素。');
  const src=PNG.sync.read(b);
  let empty=0,solid=0;
  for(let i=3;i<src.data.length;i+=4){if(src.data[i]<10)empty++;if(src.data[i]>190)solid++}
  if(Math.min(empty,solid)<w*h*.02)throw Error('请使用有人物及透明背景的 PNG。');
  if(w===1254&&h===1254)return PNG.sync.write(src);
  const a=createCanvas(w,h),c=createCanvas(1254,1254),k=1254/Math.max(w,h);
  a.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(src.data),w,h),0,0);
  c.getContext('2d').drawImage(a,(1254-w*k)/2,1254-h*k,w*k,h*k);
  return c.toBuffer('image/png');
}
export async function execute({job,material,dir,local,ask,changed,history,dataDir}){
  const source=path.join(dir,'source.png');
  await local('校验原画与透明背景',async st=>{
    await writeFile(source,prepare(material));st.output='1254 × 1254 · 正面短发双耳坠模板，保留透明背景。';
  });
  let plan;
  for(const prev of history){
    if(prev.skill!==job.skill||prev.prompt!==job.prompt||prev.status!=='failed'||prev.artifact)continue;
    const planner=prev.stages.find(s=>s.role==='planner'&&s.status==='completed');
    if(!planner)continue;
    const saved=await readFile(path.join(artifactDir(dataDir,prev.id),'source.png')).catch(()=>null);
    if(!saved||!saved.equals(await readFile(source)))continue;
    const prior=JSON.parse(planner.output.replace(/^```(?:json)?\s*|\s*```$/gi,''));
    if(prior.supported!==true||!prior.anchors||!prior.checks)continue;
    plan=prior;
    job.stages.push({role:'planner',provider:'codex',title:'相同原画与任务 · 复用验收标准',reusedFrom:prev.id,status:'completed',output:planner.output});
    changed();break;
  }
  plan??=await ask('codex','planner','看图制定分层方案与验收标准',
    spec+'检查附图是否为适合此模板的单人正面短发半身像。返回 {"supported":true,"anchors":"原图像素估测的下巴、眼睛、耳坠位置等，供主办参考，精简","checks":"小幅歪头、闭眼、耳坠摆动的可观察验收点"}。若看不到图片或明显不适用则 supported 为 false。任务 '+job.prompt,[source]);
  if(plan.supported!==true||!plan.anchors||!plan.checks)throw Error('顾问未确认原画适合此模板，请查看规划输出。');
  const points=await ask('kimi-api','lead','原图像素控制点 · 最高档',spec+
    '请对照附图校准顾问给的像素值，为本机贝塞尔曲线提供关键点。顾问已给的准确位置直接采用。只返回紧凑 JSON，各字段均为一维整数数组。jaw 为从左颈到下巴到右颈依次经过的5个点[x1,y1,x2,y2,x3,y3,x4,y4,x5,y5]。pivot 为[x,y]。browL、browR 各为从外端到眉峰到内端的三点[x外,y外,x峰,y峰,x内,y内]。eyeL、eyeR 各为最外睫毛尖、上沿最高、内眼角、下沿最低四个点的8个坐标。mouth 为左嘴角、下唇最低、右嘴角的6个坐标。earL、earR 各为[耳钉中心x,中心y,星星中心x,中心y,星星半宽,底端y]。禁止输出路径和解释。任务和参考 '+JSON.stringify([job.prompt,plan.anchors]),[source],10240);
  const rig=await local('关键点拟合贝塞尔曲线',async st=>{
    const r=points.head?points:require('./fit.cjs')(points,source);
    st.output='转轴 '+JSON.stringify(r.pivot)+' · 8 条闭合路径';return r;
  });
  const {render}=await import('./render.cjs').then(m=>m.default);
  const attempts=[];
  for(let round=0;round<=1;round++){
    const name=round?'revision':'initial';
    const target=path.join(dir,name);
    const metrics=await local('第 '+(round+1)+' 版 · 切片、回读 PSD、渲染验收图',async st=>{
      const result=await render(source,rig,target);
      st.output=JSON.stringify(result);return result;
    });
    job.artifact=name;job.metrics=metrics;changed();
    const sheet=path.join(target,'review.png');
    const review=await ask('codex','reviewer','第 '+(round+1)+' 版 · 成品视觉验收',
      spec+'你是成品验收员。第一图是原画，第二图是本地渲染的六格成品图，依次为静止、歪头闭眼张嘴、反向歪头、身体层、拆分、眉眼及耳坠单层。对照原画检查明显漏发、断裂、睫毛残影、耳坠带发和张嘴异常。按简单可动原型标准，细小边缘误差可接受。看不到成品图必须判 UNCERTAIN。返回 {"verdict":"PASS 或 REVISE 或 UNCERTAIN","observations":"实际看到的细节与具体修正建议，可给像素范围","parts":["需重画的字段名"]}。PASS 时 parts 为空。字段 '+fields.join(',')+'。验收要求和本地检测 '+JSON.stringify([plan.checks,metrics]),[source,sheet]);
    const issues=[...new Set([...metrics.problems,...(Array.isArray(review.parts)?review.parts:[])])].filter(k=>fields.includes(k));
    attempts.push({name,metrics,review});
    job.result=attempts.map((a,i)=>'第 '+(i+1)+' 版 · '+a.review.verdict+' · 身体层上部残留 '+a.metrics.stray+' px\n'+String(a.review.observations||'未提供视觉依据')).join('\n\n');
    if(review.verdict==='PASS'&&typeof review.observations==='string'&&review.observations.trim()&&Array.isArray(review.parts)&&!review.parts.length&&!issues.length){
      job.accepted=true;job.result+='\n\n通过视觉验收 · 九层 PSD、透明切片、动作预演已保存。';return;
    }
    if(round||!issues.length||!['PASS','REVISE'].includes(review.verdict))throw Error('验收未通过，已保留预演和草稿，不再自动付费重试。');
    const old=Object.fromEntries(issues.map(k=>[k,rig[k]]));
    const patch=await ask('kimi-api','revision','只重画 '+issues.join('、'),
      spec+rules+'第一图是原画，第二图为当前效果。只重画下列字段 '+JSON.stringify(issues)+'。旧路径及验收意见 '+JSON.stringify([old,review.observations,metrics]),[source,sheet],9216);
    for(const key of issues){
      if(!Object.hasOwn(patch,key))throw Error('修订字段缺失，保留原稿。');
      rig[key]=patch[key];
    }
  }
}
