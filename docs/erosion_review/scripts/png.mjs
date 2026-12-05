import zlib from 'node:zlib'; import { writeFileSync } from 'node:fs';
const crcT=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc=b=>{let c=~0;for(const x of b)c=crcT[(c^x)&255]^(c>>>8);return(~c)>>>0;};
const chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]);const c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c]);};
export function png(path,w,h,rgb){const raw=Buffer.alloc((w*3+1)*h);for(let y=0;y<h;y++){Buffer.from(rgb.buffer,rgb.byteOffset+y*w*3,w*3).copy(raw,y*(w*3+1)+1);}
 const ih=Buffer.alloc(13);ih.writeUInt32BE(w,0);ih.writeUInt32BE(h,4);ih[8]=8;ih[9]=2;
 writeFileSync(path,Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ih),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]));}
// hillshade with optional river/lake overlay; px = pixels per cell
export function shade(h,n,spacing,{river,level,x0=0,x1=n,px=3,exag=1.5}={}){const m=x1-x0,W=m*px;const out=new Uint8Array(W*W*3);
 const at=(x,y)=>h[Math.max(0,Math.min(n-1,y))*n+Math.max(0,Math.min(n-1,x))];
 const L=[-0.55,0.62,-0.56];
 for(let y=0;y<m;y++)for(let x=0;x<m;x++){const X=x+x0,Y=y+x0;const dx=(at(X+1,Y)-at(X-1,Y))/(2*spacing)*exag,dy=(at(X,Y+1)-at(X,Y-1))/(2*spacing)*exag;
  const inv=1/Math.hypot(dx,1,dy);let s=Math.max(0,(-dx*L[0]+L[1]-dy*L[2])*inv);s=0.15+0.85*s;let c=[s*225,s*220,s*205];
  const i=Y*n+X; if(level&&Number.isFinite(level[i]))c=[60,120,150]; else if(river&&river[i])c=[40,150,220];
  for(let v=0;v<px;v++)for(let u=0;u<px;u++){const p=((y*px+v)*W+x*px+u)*3;out[p]=c[0];out[p+1]=c[1];out[p+2]=c[2];}}
 return {W,out};}
export function sheet(path,tiles,cols){const W=tiles[0].W,g=6,rows=Math.ceil(tiles.length/cols),w=cols*W+(cols-1)*g,h=rows*W+(rows-1)*g;const rgb=new Uint8Array(w*h*3).fill(20);
 tiles.forEach((t,k)=>{const cx=(k%cols)*(W+g),cy=Math.floor(k/cols)*(W+g);for(let y=0;y<W;y++)rgb.set(t.out.subarray(y*W*3,(y+1)*W*3),((cy+y)*w+cx)*3);});png(path,w,h,rgb);}
