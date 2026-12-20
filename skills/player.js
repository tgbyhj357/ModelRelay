const $=id=>document.getElementById(id),screens=[...document.querySelectorAll('canvas')];
const names={body:'身体与颈部',head:'头部与头发',browL:'左眉',browR:'右眉',eyeL:'左眼',eyeR:'右眼',mouth:'嘴巴',earL:'左耳坠',earR:'右耳坠'};
for(const [id,title] of Object.entries(names))$('layer').add(new Option(title,id));
const load=async()=>Promise.all(assets.flatMap(a=>Object.values(a.parts).map(async p=>{let img=new Image();img.src=p.url;await img.decode();p.img=img})));
const TAU=Math.PI*2,s=Math.sin,c=Math.cos,clamp=x=>Math.min(1,Math.max(0,x)),smooth=x=>clamp(x)**2*(3-2*clamp(x));
const pulse=(u,span)=>u<0||u>=span?0:s(Math.PI*u/span)**2;
__DRAW__
const render=(c,a,p)=>drawPortrait(c,a,p,$('layer').value,smooth,TAU);
let paused=false,t=0,last=0,mode='auto',spread=0,opening=false,drag=null,theta=0,omega=0,angle=0;
const clock=(a,b)=>a-b;
function evalPose(t,dt){
 let playing=mode==='auto',p=t%6;
 let blink=playing?pulse(p-1.05,.26)+pulse(p-4.1,.22)+pulse(p-4.41,.2):mode==='blink'?pulse(t,.62):0;
 let talk=(playing?smooth((p-1.65)*4)*smooth((3.83-p)*4):mode==='say'?smooth(t*5)*smooth((2.25-t)*4):0)*(.23+.52*s(t*13)**2+.24*s(t*7.1)**2);
 let wanted=drag??(playing?.067*s(TAU*t/6)+.019*s(2*TAU*t/6):mode==='nod'?.093*s(t*2.8)*smooth((2.25-t)*4):0);
 if(mode==='still'&&drag===null){angle=0;theta=omega=0}
 const prev=angle;angle+=(wanted-angle)*(1-Math.exp(-14*dt));
 // Gravity restores the pendant to vertical. The acceleration of the head drives it.
 const speed=(angle-prev)/Math.max(.0001,dt);
 for(let i=0;i<5;i++){omega+=(-105*s(theta)-5.8*omega+8*speed)*dt/5;theta+=omega*dt/5}
 spread+=(Number(opening)-spread)*(1-Math.exp(-10*dt));
 return {angle,blink,talk,swing:theta-angle,breath:playing?5*s(TAU*t/3):0,spread};
}
function draw(pose){screens.forEach((canvas,i)=>render(canvas,assets[i],pose))}
let state={angle:0,breath:0,blink:0,talk:0,swing:0,spread:0};
function frame(now){
 const dt=Math.max(.001,Math.min(.045,(now-last)/1000));last=now;
 if(!paused||drag!==null){if(!paused)t+=dt;state=evalPose(t,dt)}
 if(!window.offlineRender)draw(state);requestAnimationFrame(frame)
}
function pause(value){paused=value;$('pause').textContent=paused?'播放':'暂停'}
function choose(next){mode=next;t=0;pause(false);$('layer').value='';opening=false;$('mix').setAttribute('aria-pressed','false')}

$('pause').onclick=()=>{if(mode!=='auto'){opening=false;spread=0;choose('auto')}else pause(!paused)};
for(let a of ['blink','say','nod'])$(a).onclick=()=>{choose(a);$('pause').textContent='自动演示'};
$('reset').onclick=()=>{choose('still');spread=0;$('pause').textContent='自动演示'};
$('mix').onclick=()=>{opening=!opening;$('mix').setAttribute('aria-pressed',String(opening));$('layer').value='';if(paused)pause(false)};
let bg=0;$('back').onclick=()=>{bg=(bg+1)%3;for(const canvas of screens)canvas.style.background=['','#151622','#fff'][bg]};
for(let canvas of screens){
 const move=e=>{let r=canvas.getBoundingClientRect();drag=.16*((e.clientX-r.left)/r.width-.5)};
 canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId);move(e)};
 canvas.onpointermove=e=>{if(canvas.hasPointerCapture(e.pointerId))move(e)};
 canvas.onlostpointercapture=()=>{drag=null;if(paused)pause(false)};
}
load().then(()=>{window.framesReady=true;window.drawPose=pose=>{window.offlineRender=true;pause(true);state=pose;draw(pose)};requestAnimationFrame(frame)});
