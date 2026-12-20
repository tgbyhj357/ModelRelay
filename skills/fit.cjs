// Fit explicit quadratic and cubic segments to image-space landmarks supplied by the worker.
module.exports=function fit(input){
 function get(key,n){
   const a=input[key]?.flat();
   if(!a||a.length!==n||!a.every(x=>Number.isFinite(x)&&x>=0&&x<=1254))throw Error(key+' 控制点不完整，未自动重试。');
   return a;
 }
 const R=x=>Math.round(Math.max(0,Math.min(1254,x)));
 const p=(x,y)=>R(x)+' '+R(y)+' ';
 function brow(k){
   const [x,y,a,b,u,v]=get(k,6),w=u-x,h=Math.abs(w)*.084;
   return 'M'+p(x,y)+'Q'+p(x+.26*w,b)+p(a,b)+'Q'+p(u-.12*w,b)+p(u,v)+'Q'+p(a,b+h*1.1)+p(x,y)+'Z';
 }
 function eye(k){
   const [x,y,a,b,u,v,m,n]=get(k,8),w=u-x,h=n-b;
   if(h<=0||Math.abs(w)<25)throw Error('眼部位置不可靠。');
   const q=(dx,dy)=>p(x+w*dx,b+h*dy);
   // Leave the side lock outside the outer corner. Include the double lid, lash spikes and lower lash line.
   return 'M'+p(x,y-2)+' Q'+q(.10,.43)+q(.14,.34)+' L'+q(.073,.17)+' L'+q(.21,.21)+' L'+q(.235,.15)+' L'+q(.23,.015)+' L'+q(.32,.08)+' Q'+q(.45,-.04)+p(a,b-4)+' Q'+q(.88,-.03)+q(1.026,.28)+' L'+q(.968,.31)+' Q'+q(1.036,.49)+p(u+Math.sign(w)*4,v+5)+' Q'+q(.9,.95)+p(m,n+3)+' Q'+q(.22,1.04)+q(.105,.595)+' L'+p(x,y+3)+'Z';
 }
 function drop(k){
   const [x,y,a,b,r,end]=get(k,6),d=end-b,t=Math.min(r*.39,14),h=b-y;
   const q=(u,v)=>p(a+r*u,b+d*v);
   return 'M'+p(x-t,y)+' C'+p(x-t,y-t*1.45)+p(x+t,y-t*1.45)+p(x+t,y)+' Q'+p(x+t,y+t*.65)+p(x+t*.49,y+t)+' L'+p(x+t*.52,y+.36*h)+' Q'+q(.20,-.20)+q(1.02,0)+' Q'+q(.25,.12)+q(.07,1.02)+' L'+q(-.07,1.02)+' Q'+q(-.25,.12)+q(-1.02,0)+' Q'+q(-.20,-.20)+p(x-t*.52,y+.36*h)+' L'+p(x-t*.49,y+t)+' Q'+p(x-t,y+t*.65)+p(x-t,y)+'Z';
 }
 const [l,t,a,b,c,d,e,f,r,u]=get('jaw',10);
 if(l>=c||c>=r||t>=d||u>=d)throw Error('下颌点顺序不正确。');
 const cut=Math.min(d-9,Math.max(t,u,get('earL',6)[5],get('earR',6)[5])+11);
 const head='M0 0 L1254 0 L'+p(1254,cut)+'L'+p(r+4,cut)+'L'+p(r+1,u+2)+' Q'+p(e*2-(r+c)/2,f*2-(u+d)/2+4)+p(c,d+3)+' Q'+p(a*2-(c+l)/2,b*2-(d+t)/2+4)+p(l-1,t+2)+' L'+p(l-4,cut)+' L'+p(0,cut)+'Z';
 const [x,y,m,n,z,v]=get('mouth',6),w=z-x;
 const mouth='M'+p(x-4,y)+' Q'+p(x-3,y-6)+p(x+5,y-3)+' Q'+p(m,y+(n-y)*.77)+p(z-5,v-3)+' Q'+p(z+5,v-7)+p(z+4,v+3)+' Q'+p(z-.25*w,n+2)+p(m,n+2)+' Q'+p(x+.25*w,n+2)+p(x-4,y+3)+' Z';
 return {head,eyeL:eye('eyeL'),eyeR:eye('eyeR'),earL:drop('earL'),earR:drop('earR'),browL:brow('browL'),browR:brow('browR'),mouth,pivot:get('pivot',2)};
};
