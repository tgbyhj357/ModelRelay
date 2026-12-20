const fs=require('fs'),path=require('path'),{createCanvas,loadImage}=require('@napi-rs/canvas');
const read=f=>fs.readFileSync(path.join(__dirname,f),'utf8');
const draw=read('draw.cjs');
const drawPortrait=require('./draw.cjs');
const render=(c,a,p)=>drawPortrait(c,a,p,'',x=>Math.min(1,x)**2*(3-2*Math.min(1,x)),2*Math.PI);
module.exports=async({folder,data,label,src,roles})=>{
 const assets=structuredClone(data);
 for(const [k,p] of Object.entries(data.parts)){
   const raw=fs.readFileSync(path.join(folder,p.file));
   p.img=await loadImage(raw);assets.parts[k].url='data:image/png;base64,'+raw.toString('base64');
 }
 const html=read('preview.html').replace('__ASSETS__',()=>JSON.stringify([assets])).replace('__ENGINE__',()=>read('player.js').replace('__DRAW__',()=>draw));
 fs.writeFileSync(path.join(folder,'preview.html'),html);
 const N=1254,L=540,canvas=createCanvas(3*L,2*L),g=canvas.getContext('2d');
 g.fillStyle='#ceddea';g.fillRect(0,0,L*3,L*2);
 for(const [i,angle,blink,talk,spread] of [[0,0,0,0,0],[1,.09,1,.9,0],[2,-.09,0,0,0],[4,0,0,0,1]]){
   const f=createCanvas(840,840);render(f,data,{angle,blink,talk,spread,breath:4,swing:-angle*1.35});
   g.drawImage(f,(i%3)*L,Math.floor(i/3)*L,L,L);
 }
 const P=data.parts;
 g.drawImage(P.body.img,P.body.left*L/N,L+P.body.top*L/N,P.body.width*L/N,P.body.height*L/N);
 for(const [j,k] of roles.slice(2).entries()){
   const p=P[k],col=j>=5?j-5:j%2,row=j>=5?3:Math.floor(j/2),scale=Math.min(232/p.width,(j<5?108:192)/p.height);
   const cx=L*2+L*(j===4?.5:col?.75:.25),cy=L+[64,182,285,426][row];
   g.drawImage(p.img,cx-scale*p.width/2,cy-scale*p.height/2,scale*p.width,scale*p.height);
 }
 g.fillStyle='#37485c';
 for(let i=1;i<3;i++)g.fillRect(i*L-1,0,2,L*2);
 g.fillRect(0,L-1,L*3,2);
 fs.writeFileSync(path.join(folder,'review.png'),canvas.toBuffer('image/png'));
 let stray=0;
 for(let i=0;i<620*N;i++)if(!label[i]&&src[i*4+3]>=128)stray++;
 const problems=new Set();
 if(stray>0)problems.add('head');
 for(const k of roles.slice(2)){
   const p=P[k];
   if(p.count<30||p.width>N*.32||p.height>N*.34||p.count/(p.width*p.height)>.985)problems.add(k);
 }
 for(const k of ['eye','brow','ear'])if(P[k+'L'].left>=P[k+'R'].left){problems.add(k+'L');problems.add(k+'R')}
 return {layers:9,stray,region:'身体层 y < 620 且 alpha ≥ 128',problems:[...problems]};
};
