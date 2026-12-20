import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
const {PNG}=createRequire(import.meta.url)('pngjs');

const boardBrief=[
  '将全部图片作为同一套展板联审，尊重用户指定的受众、阅读场景、先后顺序和保留要求。用图号及对应 Board 编号定位，不要把各张孤立点评后直接拼接。',
  '先说明整组的阅读路径、信息层级、叙事衔接与重复或缺失。对照各板标题和主图位置、网格基线、页边距、留白密度、字级、图例配色、编号、图注及中英混排。指出哪些关系值得保留，哪些应统一。优先找影响理解的具体差异。',
  '随后按图逐一给可操作的修改，指明版面位置和元素、观察到的问题、影响及如何改，并说明应对齐哪一板的哪个元素。最后列出最先做的 1–3 项和修改后复查方法。不要为凑数虚构缺陷。',
  '只依据可见内容区分观察与推断。像素图不足以确认真实字号、精确毫米数、印刷分辨率或小字内容，无法辨认处标明需局部放大。未收到或看不清某张时点明图号，不得假装看过。'
].join('\n');

export async function execute({job,material,root,local,ask,signal}){
  const tmp=await mkdtemp(path.join(root,'picture-'));
  try{
    const images=material.images||[material.png||material];
    const labels=job.imageLabels||['图 1'];
    if(images.length!==labels.length)throw Error('附件数量与提交记录不符，已停止调用。');
    const files=[],dimensions=[];
    await local('校验图片并移除附带元数据',async st=>{
      let total=0;
      for(const [i,png] of images.entries()){
        signal.throwIfAborted();
        const b=Buffer.from(png,'base64');
        if(b.length<33||b.readUInt32BE(12)!==0x49484452)throw Error(labels[i]+' PNG 无效。');
        const w=b.readUInt32BE(16),h=b.readUInt32BE(20);
        if(!w||!h||w>4096||h>4096||w*h>12582912)throw Error(labels[i]+' 单边不能超过 4096 像素，合计不超过 1200 万像素。');
        let data;
        try{data=PNG.sync.write(PNG.sync.read(b),{deflateLevel:6})}catch{throw Error(labels[i]+' 无法解码，请重新导出。')}
        if(data.length>6291456)throw Error(labels[i]+' 重新编码后超过 6 MiB，请缩小后再试。');
        total+=data.length;
        if(total>24*1024*1024)throw Error('图片重新编码后超过 24 MiB，请减少图片或缩小后再试。');
        const file=path.join(tmp,'image-'+(i+1)+'.png');
        await writeFile(file,data,{mode:0o600});
        files.push(file);
        dimensions.push(labels[i]+' · '+w+' × '+h+' 像素');
      }
      st.output=dimensions.join('\n');
    });
    const boards=job.taskType==='boards',multi=images.length>1;
    const guide=multi?'以下 '+images.length+' 张图按附件顺序编号，编号仅用于定位，尺寸为本次传入的像素值。请在同一次回答中结合所有图片。\n'+dimensions.join('\n')+'\n':'';
    const request=guide+(boards?boardBrief+'\n':'')+(material.text?JSON.stringify({task:job.prompt,referenceText:material.text}):job.prompt);
    job.result=await ask(job.lead,'lead',boards?'展板联审':multi?'多图问答':'图片问答',request,files,multi?8192:4096);
  }finally{await rm(tmp,{recursive:true,force:true}).catch(()=>{})}
}
