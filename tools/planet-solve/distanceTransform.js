// Exact Euclidean distance between grid-cell centres on a rectangular raster.
// This diagnostic does not infer a continuous shoreline between cells.
function squaredDistance1d(f,n) {
    const v=new Int32Array(n),z=new Float64Array(n+1),d=new Float64Array(n);
    let k=0;v[0]=0;z[0]=-Infinity;z[1]=Infinity;
    for(let q=1;q<n;q++){
        let s;
        do {
            const p=v[k];s=((f[q]+q*q)-(f[p]+p*p))/(2*(q-p));
            if(s<=z[k])k--;else break;
        } while(k>=0);
        if(k<0){k=0;v[0]=q;z[0]=-Infinity;z[1]=Infinity;}
        else{k++;v[k]=q;z[k]=s;z[k+1]=Infinity;}
    }
    k=0;
    for(let q=0;q<n;q++){while(z[k+1]<q)k++;d[q]=(q-v[k])**2+f[v[k]];}
    return d;
}

export function distanceToMask(mask,width,height,spacing) {
    if(!(mask instanceof Uint8Array)||!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||
       mask.length!==width*height||!Number.isFinite(spacing)||spacing<=0)throw new Error('Invalid distance grid');
    const result=new Float64Array(mask.length);
    if(!mask.some(Boolean)){result.fill(Infinity);return result;}
    const intermediate=new Float64Array(mask.length),line=new Float64Array(Math.max(width,height));
    const absent=(width+height+1)**2;
    for(let y=0;y<height;y++){
        for(let x=0;x<width;x++)line[x]=mask[y*width+x]?0:absent;
        intermediate.set(squaredDistance1d(line,width),y*width);
    }
    for(let x=0;x<width;x++){
        for(let y=0;y<height;y++)line[y]=intermediate[y*width+x];
        const d=squaredDistance1d(line,height);
        for(let y=0;y<height;y++)result[y*width+x]=Math.sqrt(d[y])*spacing;
    }
    return result;
}
