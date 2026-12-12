// Procedural, local-space reference geometry. This is a lab teacher candidate,
// not an asset format or a production scattering implementation.
const v = (x, y, z) => [x, y, z];
const add = (a, b) => a.map((n, i) => n + b[i]);
const sub = (a, b) => a.map((n, i) => n - b[i]);
const mul = (a, s) => a.map(n => n * s);
const cross = (a, b) => v(a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]);
const unit = a => mul(a, 1 / (Math.hypot(...a) || 1));
const mix = (a, b, t) => a * (1 - t) + b * t;

function random(seed) {
    let state = seed >>> 0;
    return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}
function mesh() {
    const out = [];
    function tri(a, b, c, color, material = 0, normal) {
        const n = normal || unit(cross(sub(b, a), sub(c, a)));
        for (const p of [a, b, c]) out.push(...p, ...(typeof n === 'function' ? n(p) : n), ...color, material);
    }
    function cylinder(a, b, r0, r1, color, sides = 5) {
        const axis = unit(sub(b, a));
        const basis = unit(cross(axis, Math.abs(axis[1]) < 0.9 ? v(0,1,0) : v(1,0,0)));
        const other = unit(cross(axis, basis));
        for (let i = 0; i < sides; i++) {
            const angle = 2 * Math.PI * i / sides, next = 2 * Math.PI * (i + 1) / sides;
            const d0 = add(mul(basis, Math.cos(angle)), mul(other, Math.sin(angle)));
            const d1 = add(mul(basis, Math.cos(next)), mul(other, Math.sin(next)));
            const p0 = add(a, mul(d0,r0)), p1 = add(a,mul(d1,r0));
            const p2 = add(b,mul(d0,r1)), p3 = add(b,mul(d1,r1));
            tri(p0,p2,p1,color); tri(p1,p2,p3,color);
        }
    }
    return { out, tri, cylinder };
}

export function terrainHeight(x, z) {
    return 0.8 * Math.sin(x * 0.032) + 0.65 * Math.cos(z * 0.025) + 0.3 * Math.sin(x * 0.1 + z * 0.065) - Math.max(0, -x-90) * 0.035;
}

export function buildGround() {
    const m = mesh(), step = 3, extent = 150;
    for (let z = -extent; z < extent; z += step) for (let x = -extent; x < extent; x += step) {
        const point = (px,pz) => v(px,terrainHeight(px,pz),pz);
        const normal = p => unit(v(terrainHeight(p[0]-.2,p[2])-terrainHeight(p[0]+.2,p[2]),.4,
            terrainHeight(p[0],p[2]-.2)-terrainHeight(p[0],p[2]+.2)));
        const a=point(x,z), b=point(x+step,z), c=point(x,z+step), d=point(x+step,z+step);
        m.tri(a,c,b,[0.16,0.18,0.085],0,normal); m.tri(b,c,d,[0.16,0.18,0.085],0,normal);
    }
    const y=-0.5;
    m.tri(v(-150,y,-150),v(-150,y,150),v(-90,y,-150),[.16,.33,.36],2,v(0,1,0));
    m.tri(v(-90,y,-150),v(-150,y,150),v(-90,y,150),[.16,.33,.36],2,v(0,1,0));
    return new Float32Array(m.out);
}

export function buildConifer(seed, pine = false) {
    const rng = random(seed), m = mesh(), height = pine ? 25 : 20;
    const trunk = [0.24,0.16,0.105];
    for (let i = 0; i < 10; i++) {
        const a = height * i / 10, b = height * (i+1) / 10;
        m.cylinder(v(0,a,0),v(0,b,0),mix(.38,.035,i/10),mix(.38,.035,(i+1)/10),trunk,7);
    }
    const first = pine ? 0.52 : 0.15;
    for (let y = first; y < .98; y += .045) {
        const radius = (pine ? 4.0 : 5.0) * Math.pow(1-y, pine ? .55 : .7) * (0.8 + rng() * .3);
        const branches = 4 + Math.floor(rng()*3);
        for (let k = 0; k < branches; k++) {
            const angle = 6.283 * (k/branches + rng() * .1 + y * 3.8);
            const direction = v(Math.cos(angle), 0, Math.sin(angle));
            const origin = v(0, y * height, 0);
            const end = add(origin, add(mul(direction,radius),v(0,radius*(pine ? .2 : -.04),0)));
            m.cylinder(origin,end,.045,.008,[.19,.14,.085],3);
            const tangent = v(-direction[2],0,direction[0]);
            // Needle sprays are opaque polygons with a broken silhouette; each
            // branch has independently varied leaflets rather than an alpha card.
            for (let j = 0; j < 55; j++) {
                const t = .18 + .8 * rng(), center = add(origin,mul(sub(end,origin),t));
                const side = (rng()-.5) * (.65 + .7*t);
                const root = add(center,mul(tangent,side));
                const len = .45 + rng() * .55, wid = .11 + rng()*.12;
                const tip = add(root,add(mul(direction,len),v(0,(rng()-.5)*.25,0)));
                const color = [mix(.045,.12,rng()),mix(.12,.24,rng()),mix(.027,.065,rng())];
                const wing = mul(tangent,wid);
                const leafNormal = unit(add(v(0,.65,0),mul(tangent,(rng()-.5)*.8)));
                m.tri(add(root,wing),sub(root,wing),tip,color,1,leafNormal);
            }
        }
    }
    return new Float32Array(m.out);
}

export function instances(seed, spacing, extent, probability, scaleMin, scaleMax) {
    const rng = random(seed), out = [];
    for (let z=-extent;z<=extent;z+=spacing) for (let x=-extent;x<=extent;x+=spacing) {
        if (x < -15 || rng() > probability) continue;
        const px=x+(rng()-.5)*spacing*.85, pz=z+(rng()-.5)*spacing*.85;
        const angle=rng()*Math.PI*2, size=mix(scaleMin,scaleMax,rng());
        out.push(px,terrainHeight(px,pz),pz,size,Math.cos(angle),Math.sin(angle),.82+rng()*.3,0);
    }
    return new Float32Array(out);
}

// A small, static stand-in for ground cover, kept outside the production renderer.
export function buildGrass() {
    const rng=random(8421), m=mesh();
    for (let i=0;i<18000;i++) {
        const x=-105+rng()*210, z=-105+rng()*210;
        if(x < -88 || (x > -15 && rng() < .18)) continue;
        const y=terrainHeight(x,z), angle=rng()*Math.PI*2;
        const h=.18+rng()*.52, w=.025+rng()*.035;
        const dx=Math.cos(angle)*w, dz=Math.sin(angle)*w;
        const color=[.12+rng()*.10,.19+rng()*.13,.055+rng()*.055];
        m.tri(v(x-dx,y,z-dz),v(x+dx,y,z+dz),v(x+dx*2,y+h,z+dz*2),color,3,v(0,1,0));
    }
    return new Float32Array(m.out);
}
