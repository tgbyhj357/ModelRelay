const fs=require('fs'), path=require('path'), {PNG}=require('pngjs'), {createCanvas,Path2D}=require('@napi-rs/canvas'),psd=require('ag-psd');
psd.initializeCanvas(createCanvas);

exports.render=async function(sourceFile,rig,folder){
const source=PNG.sync.read(fs.readFileSync(sourceFile));
const N=source.width, src=source.data, size=N*N;
const roles=['body','head','browL','browR','eyeL','eyeR','mouth','earL','earR'];
const names=['01_Body_Neck','02_Head_Hair','03_Brow_L','04_Brow_R','05_Eye_L','06_Eye_R','07_Mouth','08_Drop_L','09_Drop_R'];
if(source.height!==N||N!==1254)throw Error('wrong size');
function mask(svg){
 if(typeof svg!=='string'||svg.length>6000||/[^0-9 ,.+\-MLCQSZHVTAmlcqszhvtae\n\t]/.test(svg))throw Error('bad path');
 let c=createCanvas(N,N).getContext('2d');c.fill(new Path2D(svg));
 const m=c.getImageData(0,0,N,N).data;let out=Buffer.alloc(size);
 for(let i=0;i<size;i++)out[i]=+(m[i*4+3]>127);
 return out;
}
function crop(image){
 let left=N,top=N,x1=0,y1=0,count=0;
 for(let i=0;i<size;i++)if(image[4*i+3]){
  const x=i%N,y=(i/N)|0;count++;
  left=Math.min(x,left);top=Math.min(top,y);x1=Math.max(x,x1);y1=Math.max(y,y1)
 }
 if(!count)throw Error('empty');
 const width=x1-left+1,height=y1-top+1, data=Buffer.alloc(width*height*4);
 for(let y=0;y<height;y++)image.copy(data,y*width*4,((top+y)*N+left)*4,((top+y)*N+left+width)*4);
 return {left,top,width,height,count,data}
}

if(!Array.isArray(rig.pivot)||rig.pivot.length!==2||!rig.pivot.every(x=>Number.isFinite(x)&&x>=0&&x<=1254))throw Error('转轴超出原图。');
for(const k of roles.slice(1)){
 const v=rig[k];
 if(typeof v!=='string'||v.length>4400||!/^M[0-9 ,.LQC]+Z$/i.test(v.trim())||!/[QC]/.test(v)&&k!=='head'||v.match(/[0-9.]+/g)?.some(x=>!(+x>=0&&+x<=1254)))throw Error(k+' 缺少有效像素曲线，未降级为矩形。');
}
fs.mkdirSync(folder+'/parts',{recursive:true});fs.writeFileSync(folder+'/masks.json',JSON.stringify(rig,null,2));
 const masks=roles.map((name,i)=>i?mask(rig[name]):null), textures=roles.map(()=>Buffer.alloc(size*4));
 const label=Buffer.alloc(size);
 for(let i=0;i<size;i++){
  if(!src[i*4+3])continue;
  let index=0;
  for(let j=1;j<roles.length;j++)if(masks[j][i])index=j;
  label[i]=index;src.copy(textures[index],i*4,i*4,i*4+4);
 }
 // Unseen texture margins for small motions only. Source pixels are never repainted.
 for(let x=0;x<N;x++){
  let y=0;while(y<N&&!(textures[0][(y*N+x)*4+3]>200))y++;
  if(y===N||y<.56*N||y>.69*N)continue;
  if(x<N*.39||x>N*.61)continue;
  const start=y;while(y<start+22 && (src[(y*N+x)*4]<170 || src[(y*N+x)*4+1]<100 || src[(y*N+x)*4+3]<170))y++;
  if(y===start+22)continue;
  for(let k=1;k<=46;k++){
    const i=(start-k)*N+x;if(!label[i]||src[4*i+3]<170)break;
    src.copy(textures[0],i*4,(y*N+x)*4,(y*N+x)*4+4);
  }
 }
 for(let i=0;i<size;i++){
  const role=label[i];if(role<2||src[i*4+3]<160)continue;
  const x=i%N,y=(i/N)|0;
  // Extend adjacent cheek tones under the movable eye, brow and lip art.
  if(role<7){
    const sum=[0,0,0];let total=0;
    for(let k=0;k<12;k++){
      const sin=Math.sin(k*Math.PI/6),cos=Math.cos(k*Math.PI/6);
      for(let d=3;d<190;d+=3){
        const j=Math.round(y+d*sin)*N+Math.round(x+d*cos);
        if(label[j]!==1||src[j*4]<218||src[j*4+1]<140||src[j*4+2]<130||src[j*4+1]>228||src[j*4+1]-src[j*4+2]<2)continue;
        let w=1/(d*d);
        for(let l=0;l<3;l++)sum[l]+=src[j*4+l]*w;total+=w;break
      }
    }
    for(let l=0;l<3;l++)textures[1][i*4+l]=total?Math.round(sum[l]/total):[255,216,195][l];
    textures[1][i*4+3]=253;
  } else {
    let edge=false, neighbor=null;
    for(const dir of [-1,1]){
      for(let d=1;d<=90;d++){
        let j=i+d*dir;
        if(src[4*j+3]<135){edge=true;break}
        if(label[j]===1&&src[j*4]<105&&src[j*4+2]>src[j*4]){neighbor=j;break}
      }
    }
    if(neighbor && (!edge || y<735))src.copy(textures[1],i*4,neighbor*4,neighbor*4+4);
  }
 }
 const children=[],parts={};
 for(let j=0;j<roles.length;j++){
  const {left,top,width,height,count,data}=crop(textures[j]);let file='parts/'+names[j]+'.png';
  fs.writeFileSync(folder+'/'+file,PNG.sync.write({width,height,data}));
  children.push({name:names[j],left,top,imageData:{width,height,data:new Uint8ClampedArray(data)},blendMode:'normal',opacity:1});
  parts[roles[j]]={file,left,top,width,height,count};
 }
 const doc={width:N,height:N,children,imageData:{width:N,height:N,data:new Uint8ClampedArray(src)}};
 const raw=psd.writePsdBuffer(doc,{noBackground:true});fs.writeFileSync(folder+'/portrait.psd',raw);
 const check=psd.readPsd(raw,{useImageData:true});if(check.children.length!==9||check.bitsPerChannel!==8||check.colorMode!==3)throw Error('PSD check');
 let changed=0;
 for(let i=0;i<size;i++){
   let l=label[i]; if(src[i*4+3]&&src[i*4+3]!==textures[l][i*4+3])changed++;
 }
 const data={width:N,height:N,pivot:rig.pivot,parts};fs.writeFileSync(folder+'/layout.json',JSON.stringify(data,null,2));

 if(changed)throw Error('原画像素分配不完整。');
 return await require('./preview.cjs')({folder,data,label,src,roles,rig});
};
