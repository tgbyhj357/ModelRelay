function drawPortrait(canvas,a,pose,solo,smooth,TAU){
 let g=canvas.getContext('2d'),{pivot:[px,py],parts:P}=a;
 let {angle,breath,blink,talk,swing,spread}=pose;
 g.resetTransform();g.clearRect(0,0,canvas.width,canvas.height);g.imageSmoothingQuality='high';
 g.scale(canvas.width/1254,canvas.height/1254);
 const piece=(p)=>g.drawImage(p.img,p.left,p.top);
 if(solo){let p=P[solo],k=Math.min(1060/p.width,1060/p.height,5.5);g.translate(627,627);g.scale(k,k);g.translate(-p.left-p.width/2,-p.top-p.height/2);piece(p);return}
 // Body and collar rise on inhalation; the hem remains fixed.
 let k=0.93-0.21*spread;
 g.translate(627,1254);g.scale(k,k);g.translate(-627,-1254);
 g.save();g.translate(0,1254+75*spread);g.scale(1,1+breath/485);g.translate(0,-1254);piece(P.body);g.restore();
 g.translate(px,py-breath-100*spread);g.rotate(angle);g.translate(-px,-py);
 piece(P.head);
 for(let side of ['L','R']){
  const sign=side==='L'?-1:1;
  let p=P['ear'+side],ax=p.left+p.width/2,ay=p.top+Math.min(p.height*.07,12);
  g.save();g.translate(ax+sign*350*spread,ay+90*spread);g.rotate(swing);g.translate(-ax,-ay);piece(p);g.restore();
  p=P['brow'+side];g.save();g.translate(sign*393*spread,-100*spread-3*talk+4*blink);piece(p);g.restore();
  p=P['eye'+side];g.save();g.translate(sign*402*spread,-18*spread);
  let x=p.left,y=p.top,w=p.width,h=p.height;
  if(blink<.002)piece(p);
  else{
   // Lids converge along a curved seam. The exposed iris keeps its size.
   let b=blink, mid=y+h*.66, up=mid-(1-b)*h*.9,lo=mid+(1-b)*h*.7;
   g.save();g.beginPath();g.moveTo(x,up-h*.10*b);g.quadraticCurveTo(x+w*.5,up+h*.23*b,x+w,up-h*.10*b);
   g.lineTo(x+w,lo-h*.10*b);g.quadraticCurveTo(x+w*.5,lo+h*.23*b,x,lo-h*.10*b);g.closePath();g.clip();piece(p);g.restore();
   g.globalAlpha=smooth(b*2.7);g.fillStyle='#2e1929';
   g.beginPath();g.moveTo(x+w*.035,up-h*.08*b);
   g.quadraticCurveTo(x+w*.48,up+h*.26*b,x+w*.965,up-h*.08*b);
   g.quadraticCurveTo(x+w*.5,up+h*.05*b,x+w*.035,up-h*.08*b);g.fill();
  }
  g.restore();
 }
 let p=P.mouth,x=p.left+p.width/2,y=p.top+p.height*.48;
 g.save();g.translate(0,185*spread);
 if(talk<.03)piece(p);
 else{
  // Separate lip corners, jaw opening and tongue. No stretching the original smile.
  let w=p.width*(.41-.095*talk),h=p.width*.26*talk;
  g.translate(x,y);g.fillStyle='#702b34';g.lineWidth=2.4;g.strokeStyle='#64282e';
  g.beginPath();g.moveTo(-w,-5);g.quadraticCurveTo(0,8-h*.26,w,-5);g.bezierCurveTo(w*.55,5+h*1.25,-w*.55,5+h*1.25,-w,-5);g.closePath();g.fill();g.stroke();g.clip();
  g.fillStyle='#ed8485';g.beginPath();g.ellipse(0,h*.91+6,w*.84,h*.56,0,0,TAU);g.fill();
  g.fillStyle='#ffede1';g.fillRect(-w,-15,2*w,14);
 }
 g.restore();
}

if(typeof module!=="undefined")module.exports=drawPortrait;
