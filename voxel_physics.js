(function(root){
'use strict';

/* Teardown-style voxel destruction engine.

   Everything destructible is a voxel body: a uniform grid of material-indexed
   cubes with one rigid transform. Static bodies are the authored world; a
   connected island that loses its path to an anchor is extracted, voxel for
   voxel, into a dynamic body that keeps its exact shape. Dynamic bodies have
   real mass, centre of mass and inertia tensors and collide with the ground,
   the static voxel world, each other and the game's legacy OBB bodies through
   lattice-corner contacts resolved by a warm-started sequential impulse
   solver. Material hardness gates every hole: a bullet that drills pine can
   only chip concrete, explosions carve rough spheres whose radius depends on
   the material, and impacts, overload and fire remove voxels with the same
   primitive. Surfaces are greedy-meshed per chunk with baked ambient
   occlusion and per-voxel colour variation. */
root.createVoxelDestructionEngine=function createVoxelDestructionEngine(options){
  const THREE=options.THREE,scene=options.scene;
  const {floor,min,max,abs,sqrt,exp,sin,cos,imul,clz32}=Math;
  const noop=()=>{};
  const addStaticBox=options.addStaticBox||noop;
  const removeStaticBox=options.removeStaticBox||noop;
  const addOccluder=options.addOccluder||noop;
  const removeOccluder=options.removeOccluder||noop;
  const addStandable=options.addStandable||noop;
  const removeStandable=options.removeStandable||noop;
  const getExternalDynamicBodies=options.getDynamicBodies||(()=>[]);
  const getExternalSettledBodies=options.getSettledBodies||(()=>[]);
  const onDestroyed=options.onDestroyed||noop;
  const groundY=options.groundY||0;
  const GRAVITY=Number.isFinite(options.gravity)&&options.gravity>0?options.gravity:9.81;

  /* Rigid bodies advance at 60 Hz and are interpolated for presentation. The
     game calls update() at its own fixed rate; fractional time carries over. */
  const PHYSICS_STEP=1/60,MAX_PHYSICS_STEPS=4;
  const RENDER_CHUNK=16,COLLISION_CHUNK=8,INTEGRITY_BLOCK=4;
  const MAX_BODIES=420,MAX_BODY_POINTS=960,TINY_BODY_VOXELS=3;
  const MAX_MANIFOLD_POINTS=8,SOLVER_ITERATIONS=10;
  const CONTACT_SLOP=0.006,BAUMGARTE=0.24,MAX_BIAS_SPEED=3;
  const RESTITUTION_SPEED=1.6,WAKE_MARGIN=0.12;
  const SLEEP_LINEAR=0.1,SLEEP_ANGULAR=0.14,SLEEP_TIME=0.5;
  const MAX_LINEAR_SPEED=90,MAX_ANGULAR_SPEED=24;
  const IMPACT_SPEED=3.4,MAX_IMPACTS_PER_STEP=6;
  const STATIC_GRID_CELL=8;
  const MAX_DEBRIS=4500,MAX_SMOKE=1800,MAX_GLOW=1100,MAX_FIRES=200;

  const structures=[],chunks=[];
  const bodiesById=new Map();
  let nextBodyId=1;
  let destroyedPending=0,topologyRevision=1;

  /* Deterministic hashes keep hole edges, colour noise and fire spread stable
     under a seeded Math.random in tests while still looking irregular. */
  function hash01(i){
    let h=imul((i|0)^0x9e3779b9,2654435761)>>>0;
    h^=h>>>15;h=imul(h,2246822519)>>>0;h^=h>>>13;
    return (h>>>0)/4294967296;
  }
  const rand=options.random||(()=>Math.random());
  function clamp(v,a,b){return v<a?a:(v>b?b:v);}

  /* ---------------------------------------------------------------------
     Materials. Each voxel stores a palette index; the palette maps it to a
     physical kind and a base colour. Hardness gates which tools can remove
     a voxel; density gives mass; bond is the compressive strength used by
     the structural solver (Pa per bonded face, game scale). */
  const KIND={EMPTY:0,GLASS:1,FOLIAGE:2,WOOD:3,PLASTER:4,BRICK:5,CONCRETE:6,
    METAL:7,HEAVY:8,ROCK:9,FABRIC:10,DIRT:11};
  const KIND_PROPS=[
    null,
    {name:'glass',hardness:0.03,density:700,friction:0.32,restitution:0.12,flammable:0,bond:52000,brittle:1},
    {name:'foliage',hardness:0.02,density:120,friction:0.8,restitution:0.05,flammable:1,bond:16000,brittle:0},
    {name:'wood',hardness:0.2,density:420,friction:0.62,restitution:0.14,flammable:0.8,bond:150000,brittle:0},
    {name:'plaster',hardness:0.18,density:800,friction:0.7,restitution:0.06,flammable:0,bond:110000,brittle:1},
    {name:'brick',hardness:0.46,density:1050,friction:0.78,restitution:0.05,flammable:0,bond:380000,brittle:1},
    {name:'concrete',hardness:0.6,density:1200,friction:0.8,restitution:0.05,flammable:0,bond:520000,brittle:1},
    {name:'metal',hardness:0.84,density:2400,friction:0.5,restitution:0.18,flammable:0,bond:2400000,brittle:0},
    {name:'heavy',hardness:0.94,density:1500,friction:0.8,restitution:0.04,flammable:0,bond:3500000,brittle:0},
    {name:'rock',hardness:0.68,density:1300,friction:0.85,restitution:0.05,flammable:0,bond:900000,brittle:1},
    {name:'fabric',hardness:0.26,density:520,friction:0.9,restitution:0.02,flammable:0.55,bond:120000,brittle:0},
    {name:'dirt',hardness:0.14,density:1000,friction:0.9,restitution:0.02,flammable:0,bond:70000,brittle:0}
  ];
  const KIND_BY_NAME={glass:KIND.GLASS,foliage:KIND.FOLIAGE,leaves:KIND.FOLIAGE,wood:KIND.WOOD,
    plaster:KIND.PLASTER,brick:KIND.BRICK,masonry:KIND.BRICK,stone:KIND.BRICK,
    concrete:KIND.CONCRETE,metal:KIND.METAL,steel:KIND.METAL,heavy:KIND.HEAVY,
    rock:KIND.ROCK,fabric:KIND.FABRIC,sandbag:KIND.FABRIC,dirt:KIND.DIRT};
  const kindHardness=new Float32Array(16),kindDensity=new Float32Array(16),
    kindFriction=new Float32Array(16),kindRestitution=new Float32Array(16),
    kindFlammable=new Float32Array(16),kindBond=new Float32Array(16),kindBrittle=new Uint8Array(16);
  for(let k=1;k<KIND_PROPS.length;k++){
    const p=KIND_PROPS[k];
    kindHardness[k]=p.hardness;kindDensity[k]=p.density;kindFriction[k]=p.friction;
    kindRestitution[k]=p.restitution;kindFlammable[k]=p.flammable;kindBond[k]=p.bond;
    kindBrittle[k]=p.brittle;
  }
  function kindFromName(name,fallback){
    if(typeof name==='number')return clamp(name|0,1,KIND_PROPS.length-1);
    const k=KIND_BY_NAME[String(name||'').toLowerCase()];
    return k||fallback||KIND.BRICK;
  }

  const PALETTE_SIZE=256;
  const palKind=new Uint8Array(PALETTE_SIZE),palR=new Uint8Array(PALETTE_SIZE),
    palG=new Uint8Array(PALETTE_SIZE),palB=new Uint8Array(PALETTE_SIZE);
  const paletteLookup=new Map();
  let paletteCount=1;
  const paletteColor=new THREE.Color();
  /* Colours are quantised to 5 bits per channel; per-voxel shading noise is
     added in the shader, so the palette stays tiny even for painted props. */
  function paletteIndex(kind,r,g,b){
    const rq=clamp(Math.round(r*31),0,31),gq=clamp(Math.round(g*31),0,31),bq=clamp(Math.round(b*31),0,31);
    const key=(kind<<15)|(rq<<10)|(gq<<5)|bq;
    let index=paletteLookup.get(key);
    if(index!==undefined)return index;
    if(paletteCount>=PALETTE_SIZE){
      let best=1,bestScore=Infinity;
      for(let i=1;i<paletteCount;i++){
        if(palKind[i]!==kind)continue;
        const dr=palR[i]-rq*8.226,dg=palG[i]-gq*8.226,db=palB[i]-bq*8.226;
        const score=dr*dr+dg*dg+db*db;
        if(score<bestScore){bestScore=score;best=i;}
      }
      paletteLookup.set(key,best);return best;
    }
    index=paletteCount++;
    palKind[index]=kind;
    palR[index]=Math.round(rq*255/31);palG[index]=Math.round(gq*255/31);palB[index]=Math.round(bq*255/31);
    paletteLookup.set(key,index);
    return index;
  }
  function paletteFromColor(kind,color){
    if(color===undefined||color===null)color=0x999999;
    if(color.isColor)paletteColor.copy(color);else paletteColor.set(color);
    return paletteIndex(kind,paletteColor.r,paletteColor.g,paletteColor.b);
  }

  /* ---------------------------------------------------------------------
     Small allocation-free math helpers. Rotation matrices are row-major
     Float64Array(9); quaternions use THREE.Quaternion. */
  function quatToMatrix(q,m){
    const x=q.x,y=q.y,z=q.z,w=q.w;
    const x2=x+x,y2=y+y,z2=z+z;
    const xx=x*x2,xy=x*y2,xz=x*z2,yy=y*y2,yz=y*z2,zz=z*z2,wx=w*x2,wy=w*y2,wz=w*z2;
    m[0]=1-(yy+zz);m[1]=xy-wz;m[2]=xz+wy;
    m[3]=xy+wz;m[4]=1-(xx+zz);m[5]=yz-wx;
    m[6]=xz-wy;m[7]=yz+wx;m[8]=1-(xx+yy);
    return m;
  }
  /* World inverse inertia: R * Iinv * R^T for a symmetric local Iinv. */
  function worldInverseInertia(R,I,out){
    const a0=R[0]*I[0]+R[1]*I[3]+R[2]*I[6],a1=R[0]*I[1]+R[1]*I[4]+R[2]*I[7],a2=R[0]*I[2]+R[1]*I[5]+R[2]*I[8];
    const b0=R[3]*I[0]+R[4]*I[3]+R[5]*I[6],b1=R[3]*I[1]+R[4]*I[4]+R[5]*I[7],b2=R[3]*I[2]+R[4]*I[5]+R[5]*I[8];
    const c0=R[6]*I[0]+R[7]*I[3]+R[8]*I[6],c1=R[6]*I[1]+R[7]*I[4]+R[8]*I[7],c2=R[6]*I[2]+R[7]*I[5]+R[8]*I[8];
    out[0]=a0*R[0]+a1*R[1]+a2*R[2];out[1]=a0*R[3]+a1*R[4]+a2*R[5];out[2]=a0*R[6]+a1*R[7]+a2*R[8];
    out[3]=b0*R[0]+b1*R[1]+b2*R[2];out[4]=b0*R[3]+b1*R[4]+b2*R[5];out[5]=b0*R[6]+b1*R[7]+b2*R[8];
    out[6]=c0*R[0]+c1*R[1]+c2*R[2];out[7]=c0*R[3]+c1*R[4]+c2*R[5];out[8]=c0*R[6]+c1*R[7]+c2*R[8];
    return out;
  }
  function invertSymmetric3(m,out){
    const a=m[0],b=m[1],c=m[2],d=m[4],e=m[5],f=m[8];
    const A=d*f-e*e,B=c*e-b*f,C=b*e-c*d;
    const det=a*A+b*B+c*C;
    if(!(Math.abs(det)>1e-18)){out.fill(0);return out;}
    const inv=1/det;
    out[0]=A*inv;out[1]=B*inv;out[2]=C*inv;
    out[3]=B*inv;out[4]=(a*f-c*c)*inv;out[5]=(b*c-a*e)*inv;
    out[6]=C*inv;out[7]=(b*c-a*e)*inv;out[8]=(a*d-b*b)*inv;
    return out;
  }

  /* ---------------------------------------------------------------------
     Voxel bodies. Grid index matches the original engine: (y*nz+z)*nx+x.
     A body's local frame has its grid corner at the origin; world points are
     pos + R*(local - com). Lattice offset (ox,oy,oz) records where the grid
     sat inside the authored structure, so colour noise survives splitting. */
  function createBody(nx,ny,nz,vs,isStatic){
    const count=nx*ny*nz;
    // Install optional fields before the first collision. Growing bodies
    // in different orders as they hit, burn, sleep and split invalidates
    // optimized property access in the inner point and impulse loops.
    const body={
      id:nextBodyId++,isStatic,nx,ny,nz,vs,sx:vs,sy:vs,sz:vs,layer:nx*nz,count,
      vox:new Uint8Array(count),occupied:null,alive:null,tint:null,dmg:null,mark:null,
      activeN:0,occupiedEnd:count,ox:0,oy:0,oz:0,
      origin:new THREE.Vector3(),pos:new THREE.Vector3(),q:new THREE.Quaternion(),
      com:new THREE.Vector3(),vel:new THREE.Vector3(),angVel:new THREE.Vector3(),
      prevPos:new THREE.Vector3(),prevQ:new THREE.Quaternion(),
      R:new Float64Array([1,0,0,0,1,0,0,0,1]),
      mass:0,invMass:0,invI:new Float64Array(9),invIW:new Float64Array(9),
      sleeping:false,sleepTime:0,quiet:false,contactCount:0,impactCooldown:0,impactEnergy:0,
      minX:0,minY:0,minZ:0,maxX:0,maxY:0,maxZ:0,
      massDirty:true,pointsDirty:true,points:null,pointCount:0,
      renderChunks:null,rcx:0,rcy:0,rcz:0,renderDirty:[],
      collisionChunks:null,ccx:0,ccy:0,ccz:0,
      integrity:null,removed:false,destroyed:false,
      st:null,dObj:null,mesh:null,inner:null,drawPose:null,
      anchorBase:false,simulateLoads:false,materialKind:'masonry',
      age:0,fireCount:0,lastHitAt:0,
      indexCount:0,connectedCells:0,damaged:false,editSeedsFrom:null,
      lowX:0,lowY:0,lowZ:0,halfX:0,halfY:0,halfZ:0,solidTop:0,
      massInitialized:false,massCenter:null,materialCache:null,materialCacheN:0,
      transformStamp:0,worldStamp:-1,worldPoints:null,pointQueries:0,pointRuns:null,
      motion:null,preVel:null,pv:null,pw:null,supportList:null,supportStamp:-1,supportForce:0,
      sweptBody:null,sweptImpact:0,sweptNormal:null,sweptPoints:null,
      fractureCooldown:0,explosive:null,blastStamp:undefined,lastCrushAt:undefined,
      lastRaycastCellTests:0,renderDirtyFlags:null,alignChunks:false,rx:0,ry:0,rz:0,
      windows:null,faded:false,lastEdit:0,
      // Authored grids, loose props and pieces cut from buildings run
      // through the same meshing, mass and contact loops.
      prop:false,propRelease:false,shape:null,bondScale:1,baseColor:null,avgVoxelMass:0,
      collisionDirty:null,collisionDirtyFlags:null,pendingSeeds:null,
      supported:null,supportedVersion:-1,overlapStamp:-1
    };
    body.alive=body.vox;
    bodiesById.set(body.id,body);
    return body;
  }
  /* Mass properties from voxel densities. Inertia is about the centre of
     mass and includes each cube's own m*s*s/6 term. */
  const inertiaScratch=new Float64Array(9);
  let staticMassCells=new Int32Array(4096);
  function occupiedCells(b){
    // Grids only lose material. Keep dynamic indices in lattice order so
    // crushing and fracture sum exactly the same cells in the same order.
    const vox=b.vox;
    let indices=b.occupied,used=0;
    if(indices){
      if(b.indexCount===b.activeN)return indices;
      for(let k=0;k<b.indexCount;k++){
        const i=indices[k];if(vox[i])indices[used++]=i;
      }
    }else{
      if(b.isStatic){
        if(staticMassCells.length<b.activeN)staticMassCells=new Int32Array(b.activeN);
        indices=staticMassCells;
      }else indices=b.occupied=new Int32Array(b.activeN);
      for(let i=0;i<vox.length;i++)if(vox[i])indices[used++]=i;
    }
    b.indexCount=used;
    return indices;
  }
  // Keep the lattice scan independent of the body lifecycle. New sections,
  // static grids and edited slabs can use the same hot numeric loop.
  const moments={};
  function accumulateMass(vox,indices,count,nx,ny,nz,vs){
    const vol=vs*vs*vs;
    let mass=0,cx=0,cy=0,cz=0;
    let x0=nx,y0=ny,z0=nz,x1=0,y1=0,z1=0;
    let sxx=0,syy=0,szz=0,sxy=0,sxz=0,syz=0,self=0;
    // occupiedCells is in increasing lattice order. Reuse a row's
    // coordinates while preserving the exact order of moment sums.
    let row=-nx,gy=0,gz=0;
    for(let k=0;k<count;k++){
      const i=indices[k],p=vox[i];
      const m=kindDensity[palKind[p]]*vol;
      if(i>=row+nx){
        const line=(i/nx)|0;
        row=line*nx;gy=(line/nz)|0;gz=line-gy*nz;
      }
      const gx=i-row;
      if(gx<x0)x0=gx;if(gx>x1)x1=gx;
      if(gy<y0)y0=gy;if(gy>y1)y1=gy;
      if(gz<z0)z0=gz;if(gz>z1)z1=gz;
      const x=(gx+0.5)*vs,z=(gz+0.5)*vs,y=(gy+0.5)*vs;
      mass+=m;cx+=m*x;cy+=m*y;cz+=m*z;
      sxx+=m*x*x;syy+=m*y*y;szz+=m*z*z;sxy+=m*x*y;sxz+=m*x*z;syz+=m*y*z;
      self+=m*vs*vs/6;
    }
    moments.mass=mass;moments.cx=cx;moments.cy=cy;moments.cz=cz;
    moments.sxx=sxx;moments.syy=syy;moments.szz=szz;moments.sxy=sxy;
    moments.sxz=sxz;moments.syz=syz;moments.self=self;
    moments.x0=x0;moments.y0=y0;moments.z0=z0;
    moments.x1=x1;moments.y1=y1;moments.z1=z1;
  }
  function computeMassProperties(b){
    const indices=occupiedCells(b),vs=b.vs;
    accumulateMass(b.vox,indices,b.indexCount,b.nx,b.ny,b.nz,vs);
    const {mass,sxx,syy,szz,sxy,sxz,syz,self,x0,y0,z0,x1,y1,z1}=moments;
    b.mass=mass;
    if(mass<=0){b.invMass=0;b.invI.fill(0);b.massDirty=false;return;}
    const cx=moments.cx/mass,cy=moments.cy/mass,cz=moments.cz/mass;
    /* Parallel-axis shift of the second moments to the centre of mass. */
    const ixx=syy+szz-mass*(cy*cy+cz*cz)+self;
    const iyy=sxx+szz-mass*(cx*cx+cz*cz)+self;
    const izz=sxx+syy-mass*(cx*cx+cy*cy)+self;
    const ixy=-(sxy-mass*cx*cy),ixz=-(sxz-mass*cx*cz),iyz=-(syz-mass*cy*cz);
    const I=inertiaScratch;
    I[0]=ixx;I[1]=ixy;I[2]=ixz;I[3]=ixy;I[4]=iyy;I[5]=iyz;I[6]=ixz;I[7]=iyz;I[8]=izz;
    invertSymmetric3(I,b.invI);
    const oldCom=tmpA.copy(b.com);
    /* A static body's frame stays at its grid corner; only dynamic bodies
       rotate about their centre of mass. */
    if(b.isStatic){b.massCenter=new THREE.Vector3(cx,cy,cz);b.com.set(0,0,0);}
    else b.com.set(cx,cy,cz);
    if(!b.isStatic){
      /* Keep every voxel at its world position while the centre moves. */
      const dx=cx-oldCom.x,dy=cy-oldCom.y,dz=cz-oldCom.z,R=b.R;
      const wx=R[0]*dx+R[1]*dy+R[2]*dz,wy=R[3]*dx+R[4]*dy+R[5]*dz,wz=R[6]*dx+R[7]*dy+R[8]*dz;
      if(b.massInitialized){
        b.pos.x+=wx;b.pos.y+=wy;b.pos.z+=wz;
        b.prevPos.x+=wx;b.prevPos.y+=wy;b.prevPos.z+=wz;
        /* Velocity of the new centre point of the same rigid motion. */
        const w=b.angVel;
        b.vel.x+=w.y*wz-w.z*wy;b.vel.y+=w.z*wx-w.x*wz;b.vel.z+=w.x*wy-w.y*wx;
      }
    }
    b.massInitialized=true;
    b.invMass=b.isStatic?0:1/mass;
    if(b.isStatic)b.invI.fill(0);
    b.massDirty=false;
    if(!b.isStatic){
      // A pancaked floor leaves empty courses in its original grid. Keep
      // the lattice coordinates, but shrink the collision envelope with it.
      b.lowX=x0*vs;b.lowY=y0*vs;b.lowZ=z0*vs;
      b.halfX=(x1+1-x0)*vs*0.5;b.halfY=(y1+1-y0)*vs*0.5;b.halfZ=(z1+1-z0)*vs*0.5;
      refreshBodyTransform(b);refreshBodyBounds(b);
      b.transformStamp=(b.transformStamp|0)+1;b.pointsDirty=true;
      if(b.inner)updateInnerOffset(b);
    }
  }
  const tmpA=new THREE.Vector3(),tmpB=new THREE.Vector3(),tmpC=new THREE.Vector3(),
    tmpD=new THREE.Vector3(),tmpE=new THREE.Vector3();
  const tmpColor=new THREE.Color();

  function bodyWorldPoint(b,lx,ly,lz,out){
    const R=b.R,x=lx-b.com.x,y=ly-b.com.y,z=lz-b.com.z;
    return out.set(b.pos.x+R[0]*x+R[1]*y+R[2]*z,b.pos.y+R[3]*x+R[4]*y+R[5]*z,
      b.pos.z+R[6]*x+R[7]*y+R[8]*z);
  }
  function bodyLocalPoint(b,wx,wy,wz,out){
    const R=b.R,x=wx-b.pos.x,y=wy-b.pos.y,z=wz-b.pos.z;
    return out.set(R[0]*x+R[3]*y+R[6]*z+b.com.x,R[1]*x+R[4]*y+R[7]*z+b.com.y,
      R[2]*x+R[5]*y+R[8]*z+b.com.z);
  }
  function voxelWorldCenter(b,i,out){
    const nx=b.nx,vs=b.vs;
    const x=i%nx,z=((i/nx)|0)%b.nz,y=(i/b.layer)|0;
    if(b.isStatic)return out.set(b.origin.x+(x+0.5)*vs,b.origin.y+(y+0.5)*vs,b.origin.z+(z+0.5)*vs);
    return bodyWorldPoint(b,(x+0.5)*vs,(y+0.5)*vs,(z+0.5)*vs,out);
  }
  function refreshBodyTransform(b){
    quatToMatrix(b.q,b.R);
    if(!b.isStatic)worldInverseInertia(b.R,b.invI,b.invIW);
  }
  /* Conservative world AABB of the occupied grid box. */
  let boundsRevision=0;
  function refreshBodyBounds(b){
    if(b.isStatic){
      b.minX=b.origin.x;b.minY=b.origin.y;b.minZ=b.origin.z;
      b.maxX=b.origin.x+b.nx*b.vs;b.maxY=b.origin.y+b.ny*b.vs;b.maxZ=b.origin.z+b.nz*b.vs;
      b.solidTop=b.maxY;
      return;
    }
    boundsRevision++;
    const R=b.R,hx=b.halfX,hy=b.halfY,hz=b.halfZ;
    const cx=b.lowX+hx-b.com.x,cy=b.lowY+hy-b.com.y,cz=b.lowZ+hz-b.com.z;
    const wx=b.pos.x+R[0]*cx+R[1]*cy+R[2]*cz,wy=b.pos.y+R[3]*cx+R[4]*cy+R[5]*cz,
      wz=b.pos.z+R[6]*cx+R[7]*cy+R[8]*cz;
    const ex=abs(R[0])*hx+abs(R[1])*hy+abs(R[2])*hz;
    const ey=abs(R[3])*hx+abs(R[4])*hy+abs(R[5])*hz;
    const ez=abs(R[6])*hx+abs(R[7])*hy+abs(R[8])*hz;
    b.minX=wx-ex;b.maxX=wx+ex;b.minY=wy-ey;b.maxY=wy+ey;b.minZ=wz-ez;b.maxZ=wz+ez;
  }

  /* ---------------------------------------------------------------------
     Rendering. Chunk vertices are in lattice units (one unit per voxel); a
     body's inner group scales by the voxel size and offsets by the centre of
     mass. The shader hashes the lattice cell under each fragment so greedy
     quads still show per-voxel colour variation. */
  function patchVoxelShader(material,key){
    material.onBeforeCompile=shader=>{
      shader.vertexShader=shader.vertexShader
        .replace('#include <common>','#include <common>\nvarying vec3 vVoxelCell;')
        .replace('#include <begin_vertex>','#include <begin_vertex>\nvVoxelCell=position-normal*0.5;');
      shader.fragmentShader=shader.fragmentShader
        .replace('#include <common>',`#include <common>
varying vec3 vVoxelCell;
float voxelHash(vec3 p){
  p=fract(p*vec3(0.1031,0.1030,0.0973));
  p+=dot(p,p.yxz+33.33);
  return fract((p.x+p.y)*p.z);
}`)
        .replace('#include <color_fragment>',`#include <color_fragment>
vec3 voxelCell=floor(vVoxelCell+0.0005);
float voxelNoise=voxelHash(voxelCell);
diffuseColor.rgb*=0.86+0.26*voxelNoise;`);
    };
    material.customProgramCacheKey=()=>key;
    return material;
  }
  /* Per-pixel lighting: large greedy quads would smear point lights from
     fires and explosions with per-vertex (Lambert) shading. */
  const voxelMaterial=patchVoxelShader(new THREE.MeshPhongMaterial({vertexColors:true,
    specular:0x000000,shininess:2}),'voxel-opaque-v3');
  const glassMaterial=patchVoxelShader(new THREE.MeshPhongMaterial({
    vertexColors:true,transparent:true,opacity:0.38,depthWrite:false,side:THREE.DoubleSide,
    specular:0x9fb4c4,shininess:90
  }),'voxel-glass-v3');
  /* Shared see-through variant for a body between the chase camera and
     the player. */
  const fadeMaterial=patchVoxelShader(new THREE.MeshPhongMaterial({
    vertexColors:true,transparent:true,opacity:0.14,depthWrite:false,specular:0x000000,shininess:2
  }),'voxel-fade-v3');
  const proxyMaterial=new THREE.MeshBasicMaterial({visible:false});
  function setBodyFaded(b,faded){
    if(!b||!b.renderChunks||!!b.faded===!!faded)return;
    b.faded=!!faded;
    if(b.windows)b.windows.visible=!faded;
    for(const entry of b.renderChunks){
      if(!entry)continue;
      const solid=entry.batch?entry.batch.mesh:entry.opaque;
      if(solid)solid.material=faded?fadeMaterial:voxelMaterial;
      if(entry.glass)entry.glass.visible=!faded&&!b.windows;
    }
  }
  function emptyProxyGeometry(){
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(0),3));
    return geometry;
  }

  /* Ambient occlusion brightness for 0..3 unoccluded neighbours. */
  const AO_CURVE=[0.47,0.66,0.83,1];
  const TINT_SHADE=new Float32Array(256);
  for(let t=0;t<256;t++)TINT_SHADE[t]=1-0.86*t/255;

  /* Growable scratch buffers shared by every remesh. */
  let meshPos=new Float32Array(4096*12),meshNorm=new Int8Array(4096*12),
    meshCol=new Uint8Array(4096*12),meshIdx=new Uint32Array(4096*6);
  let meshQuads=0;
  let glassPos=new Float32Array(1024*12),glassNorm=new Int8Array(1024*12),
    glassCol=new Uint8Array(1024*12),glassIdx=new Uint32Array(1024*6);
  let glassQuads=0;
  function growMeshBuffers(glass){
    if(glass){
      const n=glassPos.length*2;
      const p=new Float32Array(n);p.set(glassPos);glassPos=p;
      const q=new Int8Array(n);q.set(glassNorm);glassNorm=q;
      const c=new Uint8Array(n);c.set(glassCol);glassCol=c;
      const i=new Uint32Array(n/2);i.set(glassIdx);glassIdx=i;
    }else{
      const n=meshPos.length*2;
      const p=new Float32Array(n);p.set(meshPos);meshPos=p;
      const q=new Int8Array(n);q.set(meshNorm);meshNorm=q;
      const c=new Uint8Array(n);c.set(meshCol);meshCol=c;
      const i=new Uint32Array(n/2);i.set(meshIdx);meshIdx=i;
    }
  }
  /* Append one quad; corner k sits at (u0|u1, v0|v1) in the face plane. */
  function emitQuad(glass,axis,sign,plane,u0,v0,u1,v1,ox,oy,oz,a0,a1,a2,a3,r,g,b){
    const quads=glass?glassQuads:meshQuads;
    if((quads+1)*12>(glass?glassPos.length:meshPos.length))growMeshBuffers(glass);
    const P=glass?glassPos:meshPos,N=glass?glassNorm:meshNorm,C=glass?glassCol:meshCol,
      I=glass?glassIdx:meshIdx;
    const base=quads*12,vbase=quads*4;
    const u=(axis+1)%3,v=(axis+2)%3;
    const offA=axis===0?ox:axis===1?oy:oz,offU=u===0?ox:u===1?oy:oz,offV=v===0?ox:v===1?oy:oz;
    const pa=plane+offA,pu0=u0+offU,pu1=u1+offU,pv0=v0+offV,pv1=v1+offV;
    const nv=sign*127;
    for(let k=0;k<4;k++){
      const o=base+k*3;
      const cu=k===1||k===2?pu1:pu0,cv=k>=2?pv1:pv0;
      P[o+axis]=pa;P[o+u]=cu;P[o+v]=cv;
      N[o+axis]=nv;N[o+u]=0;N[o+v]=0;
      const shadeAo=AO_CURVE[k===0?a0:k===1?a1:k===2?a2:a3];
      const cr=r*shadeAo,cg=g*shadeAo,cb=b*shadeAo;
      C[o]=cr>255?255:cr;C[o+1]=cg>255?255:cg;C[o+2]=cb>255?255:cb;
    }
    /* Split along the darker diagonal so occlusion stays isotropic. */
    const flip=a0+a2>a1+a3;
    const ib=quads*6;
    if(!flip){
      if(sign>0){I[ib]=vbase;I[ib+1]=vbase+1;I[ib+2]=vbase+2;I[ib+3]=vbase;I[ib+4]=vbase+2;I[ib+5]=vbase+3;}
      else{I[ib]=vbase;I[ib+1]=vbase+2;I[ib+2]=vbase+1;I[ib+3]=vbase;I[ib+4]=vbase+3;I[ib+5]=vbase+2;}
    }else{
      if(sign>0){I[ib]=vbase+1;I[ib+1]=vbase+2;I[ib+2]=vbase+3;I[ib+3]=vbase+1;I[ib+4]=vbase+3;I[ib+5]=vbase;}
      else{I[ib]=vbase+1;I[ib+1]=vbase+3;I[ib+2]=vbase+2;I[ib+3]=vbase+1;I[ib+4]=vbase;I[ib+5]=vbase+3;}
    }
    if(glass)glassQuads++;else meshQuads++;
  }
  // Keep the WebGL buffers and vertex bindings of repeatedly hit chunks.
  // First builds are exact. Grow only when a cut exposes more surface.
  function writeAttribute(attribute,source,count){
    attribute.array.set(source.subarray(0,count*attribute.itemSize));
    publishAttribute(attribute,count);
  }
  function publishAttribute(attribute,count){
    const size=count*attribute.itemSize;
    attribute.count=count;
    attribute.updateRange.count=size;
    attribute.needsUpdate=true;
  }
  // Every face is an axis-aligned quad. Its first and opposite corners
  // enclose all four vertices. Bound active quads only, never spare GPU
  // capacity, without two Vector3 passes over every vertex.
  function boundQuads(g){
    const pos=g.attributes.position,p=pos.array;
    let x0=Infinity,y0=Infinity,z0=Infinity,x1=-Infinity,y1=-Infinity,z1=-Infinity;
    for(let i=0,end=pos.count*3;i<end;i+=6){
      const x=p[i],y=p[i+1],z=p[i+2];
      x0=min(x0,x);x1=max(x1,x);y0=min(y0,y);y1=max(y1,y);z0=min(z0,z);z1=max(z1,z);
    }
    const sphere=g.boundingSphere||(g.boundingSphere=new THREE.Sphere());
    sphere.center.set((x0+x1)/2,(y0+y1)/2,(z0+z1)/2);
    sphere.radius=Math.hypot(x1-x0,y1-y0,z1-z0)/2;
  }
  function geometryForQuads(mesh,quads){
    if(!quads)return null;
    let geometry=mesh&&mesh.geometry;
    // An unpacked batch can have a tight vertex view even when the
    // original index buffer still has spare capacity.
    if(!geometry||geometry.index.array.length<quads*6||geometry.attributes.position.array.length<quads*12){
      const capacity=geometry?Math.ceil(quads*1.25):quads;
      if(geometry)geometry.dispose();
      geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(capacity*12),3));
      geometry.setAttribute('normal',new THREE.BufferAttribute(new Int8Array(capacity*12),3,true));
      geometry.setAttribute('color',new THREE.BufferAttribute(new Uint8Array(capacity*12),3,true));
      const Index=capacity*4<65536?Uint16Array:Uint32Array;
      geometry.setIndex(new THREE.BufferAttribute(new Index(capacity*6),1));
    }
    return geometry;
  }
  function buildGeometry(glass,mesh){
    const quads=glass?glassQuads:meshQuads;
    const geometry=geometryForQuads(mesh,quads);
    if(!geometry)return null;
    const {position,normal,color}=geometry.attributes;
    writeAttribute(position,glass?glassPos:meshPos,quads*4);
    writeAttribute(normal,glass?glassNorm:meshNorm,quads*4);
    writeAttribute(color,glass?glassCol:meshCol,quads*4);
    writeAttribute(geometry.index,glass?glassIdx:meshIdx,quads*6);
    boundQuads(geometry);
    return geometry;
  }

  // Stage a chunk plus one neighbouring cell on each side. A face and
  // all eight AO samples then use fixed strides without bounds checks.
  const PAD=RENDER_CHUNK+2,meshStride=[1,PAD*PAD,PAD];
  const maskKeys=new Int32Array(RENDER_CHUNK*RENDER_CHUNK);
  const meshCells=new Uint16Array(PAD**3),opaque=new Uint8Array(PAD**3);
  // A row in each of the three face orientations fits in a word,
  // including the one-cell halo. Keep glass separate from opaque coverage.
  const stride=PAD*PAD,filledRows=new Int32Array(stride*3),solidRows=new Int32Array(stride*3);
  const faceRows=new Int32Array(RENDER_CHUNK);
  function stageChunk(b,lo,hi){
    filledRows.fill(0);solidRows.fill(0);opaque.fill(0);
    const x0=max(0,lo[0]-1),x1=min(b.nx,hi[0]+1);
    const y0=max(0,lo[1]-1),y1=min(b.ny,hi[1]+1);
    const z0=max(0,lo[2]-1),z1=min(b.nz,hi[2]+1);
    const vox=b.vox,tint=b.tint;
    let inside=false;
    for(let y=y0;y<y1;y++)for(let z=z0;z<z1;z++){
      let src=(y*b.nz+z)*b.nx+x0;
      const v=y-lo[1]+1,w=z-lo[2]+1;
      let u=x0-lo[0]+1,dst=(v*PAD+w)*PAD+u;
      for(let x=x0;x<x1;x++,u++,src++,dst++){
        const p=vox[src];if(!p)continue;
        if(x>=lo[0]&&x<hi[0]&&y>=lo[1]&&y<hi[1]&&z>=lo[2]&&z<hi[2])inside=true;
        meshCells[dst]=p|(tint?tint[src]<<8:0);
        const a=u*PAD+w,c=stride+v*PAD+u,d=2*stride+w*PAD+v;
        filledRows[a]|=1<<v;filledRows[c]|=1<<w;filledRows[d]|=1<<u;
        if(palKind[p]===KIND.GLASS)continue;
        opaque[dst]=1;
        solidRows[a]|=1<<v;solidRows[c]|=1<<w;solidRows[d]|=1<<u;
      }
    }
    return inside;
  }
  /* Greedy mesh one chunk, merging faces with identical palette, tint and
     ambient-occlusion corners. Faces between voxels of the same body are
     culled; opaque faces behind glass stay visible. */
  function meshRenderChunk(b,cx,cy,cz){
    meshQuads=0;glassQuads=0;
    const start=[cx*RENDER_CHUNK-b.rx,cy*RENDER_CHUNK-b.ry,cz*RENDER_CHUNK-b.rz];
    const lo=[max(0,start[0]),max(0,start[1]),max(0,start[2])];
    const hi=[min(b.nx,start[0]+RENDER_CHUNK),min(b.ny,start[1]+RENDER_CHUNK),min(b.nz,start[2]+RENDER_CHUNK)];
    if(!stageChunk(b,lo,hi))return;
    const base=stride+PAD+1;
    const ox=b.ox,oy=b.oy,oz=b.oz;
    for(let axis=0;axis<3;axis++){
      const u=(axis+1)%3,v=(axis+2)%3;
      const du=hi[u]-lo[u],dv=hi[v]-lo[v];
      const su=meshStride[u],sv=meshStride[v],sd=meshStride[axis];
      const active=(1<<du)-1;
      for(let sign=-1;sign<=1;sign+=2){
        const delta=sd*sign;
        for(let d=lo[axis];d<hi[axis];d++){
          const first=base+(d-lo[axis])*sd;
          const row=axis*stride+(d-lo[axis]+1)*PAD+1;
          let any=0;
          for(let j=0;j<dv;j++){
            const k=row+j,f=k+PAD*sign;
            const visible=filledRows[k]&~solidRows[f]&(solidRows[k]|~filledRows[f]);
            any|=faceRows[j]=(visible>>>1)&active;
          }
          if(!any)continue;
          maskKeys.fill(0,0,du*dv);
          for(let j=0;j<dv;j++)for(let bits=faceRows[j];bits;bits&=bits-1){
            const i=31-clz32(bits&-bits);
            const idx=first+j*sv+i*su,cell=meshCells[idx],front=idx+delta;
            const sUm=opaque[front-su],sUp=opaque[front+su];
            const sVm=opaque[front-sv],sVp=opaque[front+sv];
            const cMM=opaque[front-su-sv],cPM=opaque[front+su-sv];
            const cPP=opaque[front+su+sv],cMP=opaque[front-su+sv];
            const a0=sUm&&sVm?0:3-(sUm+sVm+cMM);
            const a1=sUp&&sVm?0:3-(sUp+sVm+cPM);
            const a2=sUp&&sVp?0:3-(sUp+sVp+cPP);
            const a3=sUm&&sVp?0:3-(sUm+sVp+cMP);
            maskKeys[j*du+i]=cell|(a0<<16)|(a1<<18)|(a2<<20)|(a3<<22);
          }
          const plane=d+(sign>0?1:0);
          for(let j=0;j<dv;j++){
            if(!faceRows[j])continue;
            for(let i=0;i<du;){
              const key=maskKeys[j*du+i];
              if(!key){i++;continue;}
              let w=1;
              while(i+w<du&&maskKeys[j*du+i+w]===key)w++;
              let h=1;
              outer:for(;j+h<dv;h++){
                for(let k=0;k<w;k++)if(maskKeys[(j+h)*du+i+k]!==key)break outer;
              }
              for(let hh=0;hh<h;hh++)for(let k=0;k<w;k++)maskKeys[(j+hh)*du+i+k]=0;
              const raw=key,p=raw&255,t=(raw>>8)&255;
              const u0=lo[u]+i,v0=lo[v]+j;
              const shade=TINT_SHADE[t];
              emitQuad(palKind[p]===KIND.GLASS,axis,sign,plane,u0,v0,u0+w,v0+h,ox,oy,oz,
                (raw>>16)&3,(raw>>18)&3,(raw>>20)&3,(raw>>22)&3,
                palR[p]*shade,palG[p]*shade,palB[p]*shade);
              i+=w;
            }
          }
        }
      }
    }
  }
  function initRenderChunks(b){
    // Large released grids can inherit meshes in the original lattice.
    b.rx=b.alignChunks?b.ox%RENDER_CHUNK:0;
    b.ry=b.alignChunks?b.oy%RENDER_CHUNK:0;
    b.rz=b.alignChunks?b.oz%RENDER_CHUNK:0;
    b.rcx=Math.ceil((b.nx+b.rx)/RENDER_CHUNK);
    b.rcy=Math.ceil((b.ny+b.ry)/RENDER_CHUNK);
    b.rcz=Math.ceil((b.nz+b.rz)/RENDER_CHUNK);
    b.renderChunks=new Array(b.rcx*b.rcy*b.rcz).fill(null);
    b.renderDirtyFlags=new Uint8Array(b.rcx*b.rcy*b.rcz);
    b.renderDirty.length=0;
  }
  function markRenderChunk(b,ci){
    if(b.renderDirtyFlags[ci])return;
    b.renderDirtyFlags[ci]=1;b.renderDirty.push(ci);
    renderQueue.add(b);
  }
  /* A voxel edit changes faces and AO in a one-voxel neighbourhood. */
  function markRenderAround(b,x,y,z){
    // Inside a chunk the entire AO halo fits in one mesh. Most cells
    // moved by a fracture land here and have already dirtied that mesh.
    const s=RENDER_CHUNK,ix=x+b.rx,iy=y+b.ry,iz=z+b.rz;
    const rx=ix%s,ry=iy%s,rz=iz%s;
    if(rx>0&&rx<s-1&&ry>0&&ry<s-1&&rz>0&&rz<s-1){
      markRenderChunk(b,(((iy/s)|0)*b.rcz+((iz/s)|0))*b.rcx+((ix/s)|0));
      return;
    }
    markRenderBox(b,x,y,z,x,y,z);
  }
  function markRenderBox(b,lx,ly,lz,hx,hy,hz,cut=null){
    const x0=max(0,((lx+b.rx-1)/RENDER_CHUNK)|0),x1=min(b.rcx-1,((hx+b.rx+1)/RENDER_CHUNK)|0);
    const y0=max(0,((ly+b.ry-1)/RENDER_CHUNK)|0),y1=min(b.rcy-1,((hy+b.ry+1)/RENDER_CHUNK)|0);
    const z0=max(0,((lz+b.rz-1)/RENDER_CHUNK)|0),z1=min(b.rcz-1,((hz+b.rz+1)/RENDER_CHUNK)|0);
    for(let cy=y0;cy<=y1;cy++)for(let cz=z0;cz<=z1;cz++)for(let cx=x0;cx<=x1;cx++){
      const ci=(cy*b.rcz+cz)*b.rcx+cx;
      if(b.renderDirtyFlags[ci])continue;
      // Irregular cuts can span the entire parent. Test the removed
      // cells in child coordinates, including the exact face/AO halo.
      if(cut&&!chunkOccupied(cut,cx*RENDER_CHUNK-b.rx-lx,cy*RENDER_CHUNK-b.ry-ly,
        cz*RENDER_CHUNK-b.rz-lz,1))continue;
      markRenderChunk(b,ci);
    }
  }
  const renderQueue=new Set();
  // A falling section with a stable surface can use the same spatial
  // batches as an intact building. Keep changes local and amortize the
  // repacking across frames, away from the actual impact.
  const packQueue=new Set();
  let renderFrame=0;
  function batchChunks(st,incremental=false){
    if(!st.activeN||st.renderChunks.length<2)return false;
    for(let y=0;y<st.rcy;y+=2)for(let z=0;z<st.rcz;z+=2)for(let x=0;x<st.rcx;x+=2){
      const parts=[];
      let vertices=0,indices=0;
      for(let dy=y;dy<min(y+2,st.rcy);dy++)for(let dz=z;dz<min(z+2,st.rcz);dz++)
        for(let dx=x;dx<min(x+2,st.rcx);dx++){
          const e=st.renderChunks[(dy*st.rcz+dz)*st.rcx+dx];
          if(!e||!e.opaque||e.batch)continue;
          parts.push(e);
          vertices+=e.opaque.geometry.attributes.position.count;
          indices+=e.opaque.geometry.index.count;
        }
      if(parts.length<2)continue;
      const g=new THREE.BufferGeometry();
      // An edited chunk may have been uploaded as an individual mesh.
      // Release those bindings before replacing its attributes with views.
      if(incremental)for(const e of parts)e.opaque.geometry.dispose();
      for(const name of ['position','normal','color']){
        const sample=parts[0].opaque.geometry.attributes[name];
        const data=new sample.array.constructor(vertices*3);
        let offset=0;
        for(const e of parts){
          const attr=e.opaque.geometry.attributes[name];
          const length=attr.count*3;
          data.set(attr.array.subarray(0,length),offset);
          // Retain a view for local edits without duplicating vertex data.
          attr.array=data.subarray(offset,offset+length);
          offset+=length;
        }
        g.setAttribute(name,new THREE.BufferAttribute(data,3,sample.normalized));
      }
      const index=vertices<65536?new Uint16Array(indices):new Uint32Array(indices);
      let offset=0,base=0;
      for(const e of parts){
        const src=e.opaque.geometry,ii=src.index.array;
        appendIndices(index,offset,ii,src.index.count,base);
        offset+=src.index.count;
        base+=src.attributes.position.count;
      }
      g.setIndex(new THREE.BufferAttribute(index,1));boundQuads(g);
      const mesh=new THREE.Mesh(g,parts[0].opaque.material);
      mesh.castShadow=true;mesh.receiveShadow=true;mesh.raycast=noop;
      mesh.matrixAutoUpdate=false;mesh.updateMatrix();
      const batch={mesh,parts,moved:0};
      for(const e of parts){
        st.inner.remove(e.opaque);e.batch=batch;
      }
      st.inner.add(mesh);
      if(incremental)return true;
    }
    return false;
  }
  // Restore at most eight original chunks on the first local edit. A
  // complete batch stays together when a support failure releases it.
  function unpackBatch(batch){
    const mesh=batch.mesh;
    mesh.parent.remove(mesh);mesh.geometry.dispose();
    for(const e of batch.parts){
      e.batch=null;
      e.opaque.material=e.owner.faded?fadeMaterial:voxelMaterial;
      e.opaque.matrixWorldNeedsUpdate=true;
      e.owner.inner.add(e.opaque);
    }
  }
  function disposeChunkMeshes(entry){
    if(!entry)return;
    if(entry.batch&&entry.batch.mesh.parent){
      const mesh=entry.batch.mesh;
      mesh.parent.remove(mesh);mesh.geometry.dispose();
    }
    entry.batch=null;
    if(entry.opaque){entry.opaque.parent&&entry.opaque.parent.remove(entry.opaque);entry.opaque.geometry.dispose();}
    if(entry.glass){entry.glass.parent&&entry.glass.parent.remove(entry.glass);entry.glass.geometry.dispose();}
    entry.opaque=null;entry.glass=null;
  }
  // Three r128 sorts transparent meshes by their world origin, then by
  // object id. All panes on one grid share that origin and render order.
  // Keep the exact triangle order, including both sides of overlapping
  // panes, but submit the grid once. Each falling grid sorts independently.
  const windowEdits=new Set(),panes=[];
  function appendIndices(out,offset,src,count,base){
    for(let i=0;i<count;i++)out[offset+i]=base+src[i];
  }
  function prepareDraws(){
    renderFrame++;
    for(const b of packQueue){
      if(b.renderDirty.length||renderFrame-b.lastEdit<12)continue;
      if(batchChunks(b,true))break;
      packQueue.delete(b);
    }
    for(const b of windowEdits){
      panes.length=0;
      for(const entry of b.renderChunks)if(entry&&entry.glass)panes.push(entry.glass);
      if(panes.length<2){
        if(b.windows){
          b.inner.remove(b.windows);b.windows.geometry.dispose();b.windows=null;
        }
        if(panes.length)panes[0].visible=!b.faded;
        continue;
      }
      panes.sort((a,c)=>a.id-c.id);
      // Write directly to the draw buffers. A tower's panes can be far
      // larger than the single-chunk scratch arrays used by the mesher.
      let quads=0;
      for(const pane of panes)quads+=pane.geometry.index.count/6;
      const geometry=geometryForQuads(b.windows,quads);
      const {position,normal,color}=geometry.attributes,index=geometry.index;
      let base=0,offset=0;
      for(const pane of panes){
        const g=pane.geometry,attrs=g.attributes,n=attrs.position.count*3;
        position.array.set(attrs.position.array.subarray(0,n),base*3);
        normal.array.set(attrs.normal.array.subarray(0,n),base*3);
        color.array.set(attrs.color.array.subarray(0,n),base*3);
        appendIndices(index.array,offset,g.index.array,g.index.count,base);
        offset+=g.index.count;
        base+=attrs.position.count;
        pane.visible=false;
      }
      publishAttribute(position,base);publishAttribute(normal,base);
      publishAttribute(color,base);publishAttribute(index,offset);
      boundQuads(geometry);
      if(b.windows)b.windows.geometry=geometry;
      else{
        const m=b.windows=new THREE.Mesh(geometry,glassMaterial);
        m.receiveShadow=true;m.raycast=noop;m.renderOrder=2;
        m.matrixAutoUpdate=false;m.updateMatrix();b.inner.add(m);
      }
      b.windows.visible=!b.faded;
    }
    panes.length=0;windowEdits.clear();
  }
  let remeshCount=0;
  function rebuildRenderChunk(b,ci){
    b.renderDirtyFlags[ci]=0;
    if(!b.isStatic&&b.renderChunks.length>1){
      b.lastEdit=renderFrame;packQueue.add(b);
    }
    const cx=ci%b.rcx,cz=((ci/b.rcx)|0)%b.rcz,cy=(ci/(b.rcx*b.rcz))|0;
    if(b.activeN)meshRenderChunk(b,cx,cy,cz);
    else meshQuads=glassQuads=0;
    remeshCount++;
    let entry=b.renderChunks[ci];
    if(!entry){entry={opaque:null,glass:null,owner:b,batch:null};b.renderChunks[ci]=entry;}
    if(entry.batch)unpackBatch(entry.batch);
    const opaque=buildGeometry(false,entry.opaque),glass=buildGeometry(true,entry.glass);
    if(opaque){
      if(entry.opaque)entry.opaque.geometry=opaque;
      else{
        const mesh=new THREE.Mesh(opaque,b.faded?fadeMaterial:voxelMaterial);
        mesh.castShadow=true;mesh.receiveShadow=true;mesh.raycast=noop;
        mesh.matrixAutoUpdate=false;mesh.updateMatrix();
        entry.opaque=mesh;b.inner.add(mesh);
      }
    }else if(entry.opaque){
      b.inner.remove(entry.opaque);entry.opaque.geometry.dispose();entry.opaque=null;
    }
    if(glass||entry.glass)windowEdits.add(b);
    if(glass){
      if(entry.glass)entry.glass.geometry=glass;
      else{
        const mesh=new THREE.Mesh(glass,glassMaterial);
        mesh.castShadow=false;mesh.receiveShadow=true;mesh.raycast=noop;mesh.renderOrder=2;
        mesh.visible=!b.faded;
        mesh.matrixAutoUpdate=false;mesh.updateMatrix();
        entry.glass=mesh;b.inner.add(mesh);
      }
    }else if(entry.glass){
      b.inner.remove(entry.glass);entry.glass.geometry.dispose();entry.glass=null;
    }
  }
  function flushBodyRender(b,limit){
    let built=0;
    while(b.renderDirty.length&&built<limit){
      const ci=b.renderDirty.pop();
      if(!b.renderDirtyFlags[ci])continue;
      rebuildRenderChunk(b,ci);built++;
    }
    if(!b.renderDirty.length)renderQueue.delete(b);
    return built;
  }
  // Physics sees edits immediately. Coalesce all edits to a chunk before
  // presentation, checking the deadline even during a single huge release.
  const clockNow=typeof performance!=='undefined'&&performance.now?()=>performance.now():()=>Date.now();
  function flushRenderQueue(maxChunks,maxMs){
    const deadline=clockNow()+maxMs;
    let built=0;
    for(const b of renderQueue){
      while(b.renderDirty.length){
        if(built>=maxChunks||(built>0&&clockNow()>=deadline))return;
        built+=flushBodyRender(b,1);
      }
    }
  }
  function createBodyVisual(b){
    const proxy=new THREE.Mesh(emptyProxyGeometry(),proxyMaterial);
    proxy.frustumCulled=false;proxy.castShadow=false;proxy.receiveShadow=false;
    const inner=new THREE.Group();
    inner.scale.setScalar(b.vs);inner.matrixAutoUpdate=false;
    proxy.add(inner);
    b.mesh=proxy;b.inner=inner;
    updateInnerOffset(b);
    proxy.raycast=function(raycaster,intersects){raycastBody(b,raycaster,intersects);};
    initRenderChunks(b);
    for(let ci=0;ci<b.renderChunks.length;ci++)markRenderChunk(b,ci);
    scene.add(proxy);
    return proxy;
  }
  function updateInnerOffset(b){
    b.inner.position.set(-(b.ox*b.vs+b.com.x),-(b.oy*b.vs+b.com.y),-(b.oz*b.vs+b.com.z));
    b.inner.updateMatrix();
  }
  function disposeBodyVisual(b){
    if(!b.mesh)return;
    renderQueue.delete(b);
    windowEdits.delete(b);packQueue.delete(b);
    if(b.windows)b.windows.geometry.dispose();
    for(const entry of b.renderChunks)disposeChunkMeshes(entry);
    scene.remove(b.mesh);
    b.mesh.geometry.dispose();
  }

  /* ---------------------------------------------------------------------
     Static collision. The character controller, camera and vehicles use
     axis-aligned Box3 colliders. Each 8^3 collision chunk greedily merges its
     solid voxels into a few boxes and rebuilds them synchronously after an
     edit. Boxes are pooled per chunk and indexed by the chunk's bounds, so
     reshaping never re-buckets them or grows the global collider list. */
  const collisionVisited=new Uint8Array(COLLISION_CHUNK*COLLISION_CHUNK*COLLISION_CHUNK);
  function initCollisionChunks(st){
    st.ccx=Math.ceil(st.nx/COLLISION_CHUNK);st.ccy=Math.ceil(st.ny/COLLISION_CHUNK);
    st.ccz=Math.ceil(st.nz/COLLISION_CHUNK);
    st.collisionChunks=new Array(st.ccx*st.ccy*st.ccz).fill(null);
    st.collisionDirty=[];st.collisionDirtyFlags=new Uint8Array(st.collisionChunks.length);
  }
  function markCollisionAround(st,x,y,z){
    const ci=(((y/COLLISION_CHUNK)|0)*st.ccz+((z/COLLISION_CHUNK)|0))*st.ccx+((x/COLLISION_CHUNK)|0);
    if(st.collisionDirtyFlags[ci])return;
    st.collisionDirtyFlags[ci]=1;st.collisionDirty.push(ci);
  }
  function rebuildCollisionChunk(st,ci){
    st.collisionDirtyFlags[ci]=0;
    const cx=ci%st.ccx,cz=((ci/st.ccx)|0)%st.ccz,cy=(ci/(st.ccx*st.ccz))|0;
    const x0=cx*COLLISION_CHUNK,y0=cy*COLLISION_CHUNK,z0=cz*COLLISION_CHUNK;
    const x1=Math.min(st.nx,x0+COLLISION_CHUNK),y1=Math.min(st.ny,y0+COLLISION_CHUNK),
      z1=Math.min(st.nz,z0+COLLISION_CHUNK);
    let chunk=st.collisionChunks[ci];
    if(chunk&&(!st.activeN||y0*st.layer>=st.occupiedEnd)){
      for(let k=0;k<chunk.used;k++)removeStaticBox(chunk.boxes[k]);
      chunk.used=0;
      return;
    }
    if(!chunk){
      const vs=st.vs,o=st.origin;
      chunk={boxes:[],used:0,bounds:new THREE.Box3(
        new THREE.Vector3(o.x+x0*vs,o.y+y0*vs,o.z+z0*vs),
        new THREE.Vector3(o.x+x1*vs,o.y+y1*vs,o.z+z1*vs))};
      st.collisionChunks[ci]=chunk;
    }
    const sx=x1-x0,sy=y1-y0,sz=z1-z0;
    const visited=collisionVisited;visited.fill(0,0,sx*sy*sz);
    const vox=st.vox,nx=st.nx,nz=st.nz,vs=st.vs,o=st.origin;
    let used=0;
    const lv=(x,y,z)=>((y-y0)*sz+(z-z0))*sx+(x-x0);
    for(let y=y0;y<y1;y++)for(let z=z0;z<z1;z++)for(let x=x0;x<x1;x++){
      if(visited[lv(x,y,z)]||!vox[(y*nz+z)*nx+x])continue;
      let xe=x+1;
      while(xe<x1&&!visited[lv(xe,y,z)]&&vox[(y*nz+z)*nx+xe])xe++;
      let ze=z+1;
      grow:for(;ze<z1;ze++){
        for(let xx=x;xx<xe;xx++)if(visited[lv(xx,y,ze)]||!vox[(y*nz+ze)*nx+xx])break grow;
      }
      let ye=y+1;
      growY:for(;ye<y1;ye++){
        for(let zz=z;zz<ze;zz++)for(let xx=x;xx<xe;xx++)
          if(visited[lv(xx,ye,zz)]||!vox[(ye*nz+zz)*nx+xx])break growY;
      }
      for(let yy=y;yy<ye;yy++)for(let zz=z;zz<ze;zz++)for(let xx=x;xx<xe;xx++)visited[lv(xx,yy,zz)]=1;
      let box=chunk.boxes[used];
      if(!box){
        box=new THREE.Box3();
        box.owner=st.mesh;box.voxelStructure=st;box._indexBounds=chunk.bounds;
        chunk.boxes.push(box);
      }
      box.voxelIndex=(y*nz+z)*nx+x;
      box.min.set(o.x+x*vs,o.y+y*vs,o.z+z*vs);
      box.max.set(o.x+xe*vs,o.y+ye*vs,o.z+ze*vs);
      if(box.active===false||!box._physicsRegistered)addStaticBox(box);
      used++;
    }
    for(let k=used;k<chunk.used;k++){
      const box=chunk.boxes[k];
      if(box.active!==false)removeStaticBox(box);
    }
    chunk.used=used;
  }
  function flushCollision(st){
    if(!st.collisionDirty||!st.collisionDirty.length)return;
    for(const ci of st.collisionDirty)if(st.collisionDirtyFlags[ci])rebuildCollisionChunk(st,ci);
    st.collisionDirty.length=0;
  }
  /* XZ hash of static bodies for world point queries. */
  const staticGrid=new Map();
  // Keep opposite city blocks in distinct buckets. XOR of two signed
  // products often put (x,z) and (-x,-z) in the same search list.
  function staticGridKey(x,z){return x*65536+z;}
  function indexStaticBody(st){
    const minX=Math.floor(st.origin.x/STATIC_GRID_CELL),maxX=Math.floor((st.origin.x+st.nx*st.vs)/STATIC_GRID_CELL);
    const minZ=Math.floor(st.origin.z/STATIC_GRID_CELL),maxZ=Math.floor((st.origin.z+st.nz*st.vs)/STATIC_GRID_CELL);
    for(let x=minX;x<=maxX;x++)for(let z=minZ;z<=maxZ;z++){
      const key=staticGridKey(x,z);
      let bucket=staticGrid.get(key);
      if(!bucket){bucket=[];staticGrid.set(key,bucket);}
      bucket.push(st);
    }
    staticBucketX=NaN;
  }
  let staticBucketX=NaN,staticBucketZ=NaN,staticBucket=null;
  function staticBucketAt(x,z){
    const gx=floor(x/STATIC_GRID_CELL),gz=floor(z/STATIC_GRID_CELL);
    if(gx!==staticBucketX||gz!==staticBucketZ){
      staticBucketX=gx;staticBucketZ=gz;staticBucket=staticGrid.get(staticGridKey(gx,gz))||null;
    }
    return staticBucket;
  }
  // Only penetration needs the coordinates. Boolean probes from flying
  // chips and adjoining faces leave the contact sample untouched.
  const staticSample={body:null,index:0,x:0,y:0,z:0,fx:0,fy:0,fz:0};
  function sampleVoxel(st,x,y,z,sample){
    const vs=st.vs,o=st.origin;
    const fx=(x-o.x)/vs,fy=(y-o.y)/vs,fz=(z-o.z)/vs;
    if(fx<0||fy<0||fz<0||fx>=st.nx||fy>=st.ny||fz>=st.nz)return false;
    const cx=fx|0,cy=fy|0,cz=fz|0,i=(cy*st.nz+cz)*st.nx+cx;
    if(!st.vox[i])return false;
    if(sample){
      sample.body=st;sample.index=i;
      sample.x=cx;sample.y=cy;sample.z=cz;
      sample.fx=fx-cx;sample.fy=fy-cy;sample.fz=fz-cz;
    }
    return true;
  }
  function staticVoxelAt(x,y,z,ignore,bucket,sample){
    if(!bucket)return false;
    for(let n=0;n<bucket.length;n++){
      const st=bucket[n];
      if(st===ignore||!st.activeN||y>st.solidTop||y<st.minY||
         x<st.minX||x>st.maxX||z<st.minZ||z>st.maxZ)continue;
      if(sampleVoxel(st,x,y,z,sample))return true;
    }
    return false;
  }
  function staticSolidAt(x,y,z,ignore){
    return staticVoxelAt(x,y,z,ignore,staticBucketAt(x,z),null);
  }
  function staticBodiesOverlapping(minX,minY,minZ,maxX,maxY,maxZ,out){
    out.length=0;
    const gx0=floor(minX/STATIC_GRID_CELL),gx1=floor(maxX/STATIC_GRID_CELL);
    const gz0=floor(minZ/STATIC_GRID_CELL),gz1=floor(maxZ/STATIC_GRID_CELL);
    const stamp=++staticOverlapStamp;
    for(let gx=gx0;gx<=gx1;gx++)for(let gz=gz0;gz<=gz1;gz++){
      const bucket=staticGrid.get(staticGridKey(gx,gz));
      if(!bucket)continue;
      for(const st of bucket){
        if(st.overlapStamp===stamp||!st.activeN)continue;
        st.overlapStamp=stamp;
        if(maxX<st.minX||minX>st.maxX||maxY<st.minY||minY>st.maxY||maxZ<st.minZ||minZ>st.maxZ)continue;
        out.push(st);
      }
    }
    return out;
  }
  let staticOverlapStamp=0;

  /* Escape direction for a point inside solid voxels of one grid, in that
     grid's axes. Walks through contiguous voxels to the first exposed face so
     interior seams never act as ledges. Each face is scored by the point's
     depth behind it one step ago (depth + v.n*dt): the face it most recently
     crossed wins, so a rebounding point keeps its floor and a fast point
     cannot be pushed out through the far side of a thin wall. */
  const escape={nx:0,ny:0,nz:0,depth:0};
  const ESCAPE_WALK=4;
  function escapeFromGrid(b,cx,cy,cz,fx,fy,fz,vx,vy,vz,crossStatic){
    const vs=b.vs,nx=b.nx,ny=b.ny,nz=b.nz,vox=b.vox;
    let bestScore=Infinity,bestDepth=-1,bestAxis=0,bestSign=0;
    const start=(cy*nz+cz)*nx+cx;
    for(let axis=0;axis<3;axis++){
      const f=axis===0?fx:(axis===1?fy:fz),speed=axis===0?vx:(axis===1?vy:vz);
      const coord=axis===0?cx:(axis===1?cy:cz),size=axis===0?nx:(axis===1?ny:nz);
      const stride=axis===0?1:(axis===1?b.layer:nx);
      for(let sign=-1;sign<=1;sign+=2){
        // Walking farther only increases the score. Keep the same axis
        // and sign tie-breaks while pruning directions that cannot win.
        const fraction=sign>0?1-f:f,bias=sign*speed*PHYSICS_STEP;
        if(fraction*vs+bias>=bestScore)continue;
        const edge=sign>0?size-1-coord:coord,step=sign*stride;
        let walk=0;
        while(walk<ESCAPE_WALK&&walk<edge&&vox[start+(walk+1)*step])walk++;
        if(walk===ESCAPE_WALK)continue;
        const depth=(fraction+walk)*vs,score=depth+bias;
        if(score>=bestScore)continue;
        if(crossStatic){
          /* Adjoining authored structures (tiers, props on slabs) share a
             solid interface: the open cell must not be inside another body. */
          const offset=(walk+1)*sign;
          const x=axis===0?cx+offset:cx,y=axis===1?cy+offset:cy,z=axis===2?cz+offset:cz;
          tmpE.set(b.origin.x+(x+0.5)*vs,b.origin.y+(y+0.5)*vs,b.origin.z+(z+0.5)*vs);
          if(staticSolidAt(tmpE.x,tmpE.y,tmpE.z,b))continue;
        }
        bestScore=score;bestDepth=depth;bestAxis=axis;bestSign=sign;
      }
    }
    if(bestDepth<0)return -1;
    escape.nx=bestAxis===0?bestSign:0;escape.ny=bestAxis===1?bestSign:0;escape.nz=bestAxis===2?bestSign:0;
    escape.depth=bestDepth;
    return bestDepth;
  }
  /* First static voxel crossed by a world segment (used to catch fast
     points that would otherwise skip a thin wall within one step). */
  const segmentHit={t:1,nx:0,ny:0,nz:0,body:null,index:-1};
  function staticSegmentHit(x0,y0,z0,x1,y1,z1){
    const single=floor(x0/STATIC_GRID_CELL)===floor(x1/STATIC_GRID_CELL)&&
      floor(z0/STATIC_GRID_CELL)===floor(z1/STATIC_GRID_CELL);
    const list=single?staticBucketAt(x0,z0):staticBodiesOverlapping(min(x0,x1),min(y0,y1),min(z0,z1),
      max(x0,x1),max(y0,y1),max(z0,z1),segmentScratch);
    return traceStaticSegment(list,x0,y0,z0,x1,y1,z1,false);
  }
  function traceStaticSegment(list,x0,y0,z0,x1,y1,z1,cover){
    segmentHit.t=Infinity;segmentHit.body=null;
    if(!list)return false;
    const dx=x1-x0,dy=y1-y0,dz=z1-z0;
    for(let k=0;k<list.length;k++){
      const st=list[k];
      if(!st.activeN||min(y0,y1)>st.solidTop||max(y0,y1)<st.minY||
         min(x0,x1)>st.maxX||max(x0,x1)<st.minX||min(z0,z1)>st.maxZ||max(z0,z1)<st.minZ)continue;
      const vs=st.vs,o=st.origin;
      let gx=(x0-o.x)/vs,gy=(y0-o.y)/vs,gz=(z0-o.z)/vs;
      const ddx=dx/vs,ddy=dy/vs,ddz=dz/vs;
      /* Clip to the grid, remembering which bound the segment entered by. */
      let t0=0,t1=1,entryAxis=-1;
      const clip=(p,d,n,axis)=>{
        if(abs(d)<1e-12)return p>=0&&p<=n;
        let a=(0-p)/d,b2=(n-p)/d;if(a>b2){const s=a;a=b2;b2=s;}
        if(a>t0){t0=a;entryAxis=axis;}if(b2<t1)t1=b2;return t0<=t1;
      };
      if(!clip(gx,ddx,st.nx,0)||!clip(gy,ddy,st.ny,1)||!clip(gz,ddz,st.nz,2))continue;
      if(t0>=segmentHit.t)continue;
      let t=t0+1e-7;
      let x=floor(gx+ddx*t),y=floor(gy+ddy*t),z=floor(gz+ddz*t);
      x=clamp(x,0,st.nx-1);y=clamp(y,0,st.ny-1);z=clamp(z,0,st.nz-1);
      const stepX=ddx>0?1:(ddx<0?-1:0),stepY=ddy>0?1:(ddy<0?-1:0),stepZ=ddz>0?1:(ddz<0?-1:0);
      const tdx=stepX?abs(1/ddx):Infinity,tdy=stepY?abs(1/ddy):Infinity,tdz=stepZ?abs(1/ddz):Infinity;
      let tx=stepX?((stepX>0?x+1:x)-gx)/ddx:Infinity;
      let ty=stepY?((stepY>0?y+1:y)-gy)/ddy:Infinity;
      let tz=stepZ?((stepZ>0?z+1:z)-gz)/ddz:Infinity;
      let lastAxis=entryAxis,tEnter=t0;
      let steps=0;
      while(x>=0&&y>=0&&z>=0&&x<st.nx&&y<st.ny&&z<st.nz&&tEnter<=t1&&steps++<4096){
        const i=(y*st.nz+z)*st.nx+x;
        if(st.vox[i]){
          // A ray touching a wall at either end has crossed no material.
          // A charge embedded in a solid cell is blocked even without an entry face.
          if(cover){
            if(min(tx,ty,tz,t1)>tEnter+1e-7)return true;
          }else if(lastAxis>=0&&tEnter<segmentHit.t){
            segmentHit.t=tEnter;segmentHit.body=st;segmentHit.index=i;
            segmentHit.nx=lastAxis===0?-stepX:0;segmentHit.ny=lastAxis===1?-stepY:0;
            segmentHit.nz=lastAxis===2?-stepZ:0;
          }
          if(!cover)break;
        }
        if(tx<=ty&&tx<=tz){tEnter=tx;x+=stepX;tx+=tdx;lastAxis=0;}
        else if(ty<=tz){tEnter=ty;y+=stepY;ty+=tdy;lastAxis=1;}
        else{tEnter=tz;z+=stepZ;tz+=tdz;lastAxis=2;}
      }
    }
    return segmentHit.body!==null;
  }
  const segmentScratch=[];

  /* ---------------------------------------------------------------------
     Ray queries. Each body's proxy mesh traverses only the cells crossed by
     the ray (Amanatides-Woo) and reports Three.js-style intersections with a
     local face normal, so callers can keep using hit.face and matrixWorld. */
  function raycastBody(b,raycaster,intersects){
    if(!b.activeN||b.removed)return;
    const ray=raycaster.ray,R=b.R;
    let ox,oy,oz,dx,dy,dz;
    if(b.isStatic){
      ox=(ray.origin.x-b.origin.x);oy=(ray.origin.y-b.origin.y);oz=(ray.origin.z-b.origin.z);
      dx=ray.direction.x;dy=ray.direction.y;dz=ray.direction.z;
    }else{
      const rx=ray.origin.x-b.pos.x,ry=ray.origin.y-b.pos.y,rz=ray.origin.z-b.pos.z;
      ox=R[0]*rx+R[3]*ry+R[6]*rz+b.com.x;oy=R[1]*rx+R[4]*ry+R[7]*rz+b.com.y;oz=R[2]*rx+R[5]*ry+R[8]*rz+b.com.z;
      const d=ray.direction;
      dx=R[0]*d.x+R[3]*d.y+R[6]*d.z;dy=R[1]*d.x+R[4]*d.y+R[7]*d.z;dz=R[2]*d.x+R[5]*d.y+R[8]*d.z;
    }
    const vs=b.vs;
    const gx=ox/vs,gy=oy/vs,gz=oz/vs;
    let t0=raycaster.near/vs,t1=raycaster.far/vs,entryAxis=-1;
    /* entryAxis records a grid face only when that bound actually clipped
       the ray; a ray starting inside the grid enters no face. */
    const clip=(p,d,n,axis)=>{
      if(Math.abs(d)<1e-12)return p>=0&&p<=n;
      let a=(0-p)/d,c=(n-p)/d;if(a>c){const s=a;a=c;c=s;}
      if(a>t0){t0=a;entryAxis=axis;}if(c<t1)t1=c;return t0<=t1;
    };
    if(!clip(gx,dx,b.nx,0)||!clip(gy,dy,b.ny,1)||!clip(gz,dz,b.nz,2)||t1<0)return;
    const start=Math.max(0,t0);
    const sample=start+Math.min(1e-6,(t1-start)*0.5);
    let x=clamp(Math.floor(gx+dx*sample),0,b.nx-1);
    let y=clamp(Math.floor(gy+dy*sample),0,b.ny-1);
    let z=clamp(Math.floor(gz+dz*sample),0,b.nz-1);
    const stepX=dx>0?1:(dx<0?-1:0),stepY=dy>0?1:(dy<0?-1:0),stepZ=dz>0?1:(dz<0?-1:0);
    const tdx=stepX?Math.abs(1/dx):Infinity,tdy=stepY?Math.abs(1/dy):Infinity,tdz=stepZ?Math.abs(1/dz):Infinity;
    let tx=stepX?((stepX>0?x+1:x)-gx)/dx:Infinity;
    let ty=stepY?((stepY>0?y+1:y)-gy)/dy:Infinity;
    let tz=stepZ?((stepZ>0?z+1:z)-gz)/dz:Infinity;
    /* The entry face of the first cell comes from the grid boundary we
       clipped against; a ray starting inside a solid cell sees no face. */
    let enter=t0,axis=entryAxis;
    let tests=0;
    while(x>=0&&y>=0&&z>=0&&x<b.nx&&y<b.ny&&z<b.nz){
      if(enter>t1)break;
      tests++;
      const i=(y*b.nz+z)*b.nx+x;
      if(b.vox[i]&&axis>=0&&enter>=raycaster.near/vs-1e-9){
        const distance=enter*vs;
        if(distance>=raycaster.near&&distance<=raycaster.far){
          const point=new THREE.Vector3().copy(ray.direction).multiplyScalar(distance).add(ray.origin);
          const normal=new THREE.Vector3(axis===0?-stepX:0,axis===1?-stepY:0,axis===2?-stepZ:0);
          intersects.push({distance,point,object:b.mesh,
            face:{a:0,b:0,c:0,normal,materialIndex:0},faceIndex:0,
            instanceId:i,voxelIndex:i,voxelBody:b});
          b.lastRaycastCellTests=tests;
          return;
        }
      }
      if(tx<=ty&&tx<=tz){enter=tx;x+=stepX;tx+=tdx;axis=0;}
      else if(ty<=tz){enter=ty;y+=stepY;ty+=tdy;axis=1;}
      else{enter=tz;z+=stepZ;tz+=tdz;axis=2;}
    }
    b.lastRaycastCellTests=tests;
  }

  /* ---------------------------------------------------------------------
     Body lifecycle. */
  const dynamicBodies=chunks;
  function finalizeStaticBody(st){
    refreshBodyTransform(st);refreshBodyBounds(st);
    st.pos.copy(st.origin);
    createBodyVisual(st);
    st.mesh.position.copy(st.origin);st.mesh.updateMatrixWorld(true);st.mesh.matrixAutoUpdate=false;
    initCollisionChunks(st);
    for(let ci=0;ci<st.collisionChunks.length;ci++)rebuildCollisionChunk(st,ci);
    st.mesh.userData={kind:'voxelField',cameraFade:true,voxelStructure:st,voxelBody:st,
      voxelFrustumBounds:new THREE.Box3(st.origin.clone(),new THREE.Vector3(st.maxX,st.maxY,st.maxZ))};
    addOccluder(st.mesh);addStandable(st.mesh);
    structures.push(st);indexStaticBody(st);
    flushBodyRender(st,Infinity);
  }
  function registerDynamicBody(b,sourceStructure){
    b.st=sourceStructure||null;
    refreshBodyTransform(b);refreshBodyBounds(b);
    b.prevPos.copy(b.pos);b.prevQ.copy(b.q);
    createBodyVisual(b);
    b.mesh.position.copy(b.pos);b.mesh.quaternion.copy(b.q);b.mesh.updateMatrixWorld(true);
    b.mesh.userData={kind:'voxelChunk',cameraFade:true,voxelChunk:b,voxelBody:b,
      voxelStructure:sourceStructure||null,minX:b.minX,maxX:b.maxX,minZ:b.minZ,maxZ:b.maxZ};
    addOccluder(b.mesh);addStandable(b.mesh);
    dynamicBodies.push(b);
    if(dynamicBodies.length>MAX_BODIES)retireExcessBodies();
    return b;
  }
  function removeDynamicBody(b,toDebris){
    if(b.removed)return;
    if(toDebris&&b.activeN)shatterBodyToDebris(b,0);
    b.removed=true;
    wakeRegion(b.minX,b.minY,b.minZ,b.maxX,b.maxY,b.maxZ,b);
    removeOccluder(b.mesh);removeStandable(b.mesh);
    disposeBodyVisual(b);
    const i=dynamicBodies.indexOf(b);if(i>=0)dynamicBodies.splice(i,1);
    bodiesById.delete(b.id);
    contactCache.delete(b.id);
    b.activeN=0;
  }
  /* The rubble budget retires the smallest sleeping bodies first, turning
     them into loose debris particles at their current pose. */
  function retireExcessBodies(){
    while(dynamicBodies.length>MAX_BODIES){
      let victim=null,best=Infinity;
      for(const b of dynamicBodies){
        const score=b.activeN*(b.sleeping?1:6)+(b.sleeping?0:1e6);
        if(score<best){best=score;victim=b;}
      }
      if(!victim)break;
      removeDynamicBody(victim,true);
    }
  }

  /* ---------------------------------------------------------------------
     Voxel edits. removeVoxel keeps every derived structure consistent:
     render and collision chunks, structural blocks, mass, contact points. */
  const editBodies=new Set();
  function removeVoxel(b,i){
    const p=b.vox[i];if(!p)return false;
    const nx=b.nx,nz=b.nz,x=i%nx,z=((i/nx)|0)%nz,y=(i/b.layer)|0;
    if(b.integrity)weakenIntegrity(b,i,x,y,z,255);
    b.vox[i]=0;b.activeN--;b.damaged=true;
    if(b.dmg)b.dmg[i]=0;
    if(b.tint)b.tint[i]=0;
    markRenderAround(b,x,y,z);
    if(b.isStatic){
      markCollisionAround(b,x,y,z);
      topologyRevision=(topologyRevision+1)>>>0||1;
    }else{b.massDirty=true;b.pointsDirty=true;}
    b.editSeedsFrom=b.editSeedsFrom||[];
    b.editSeedsFrom.push(i);
    editBodies.add(b);
    if(b.explosive&&!b.explosive.triggered)armExplosive(b,0.04+rand()*0.22);
    return true;
  }
  function setVoxelTint(b,i,value){
    if(!b.vox[i])return;
    if(!b.tint)b.tint=new Uint8Array(b.count);
    if(b.tint[i]>=value)return;
    b.tint[i]=value;
    const nx=b.nx,nz=b.nz;
    markRenderAround(b,i%nx,(i/b.layer)|0,((i/nx)|0)%nz);
  }

  /* Flush edits: rebuild collision, detach or split islands, refresh mass. */
  let processingEdits=false;
  function processEdits(context){
    if(processingEdits||!editBodies.size)return;
    processingEdits=true;
    try{
      for(let pass=0;pass<6&&editBodies.size;pass++)processEditPass(pass===0?context:null);
    }finally{processingEdits=false;}
    flushDestroyed();
  }
  function processEditPass(context){
    const list=Array.from(editBodies);editBodies.clear();
    for(const b of list){
      const removed=b.editSeedsFrom||[];b.editSeedsFrom=null;
      if(b.removed)continue;
      if(b.isStatic){
        flushCollision(b);
        wakeRemovedVoxels(b,removed);
        checkDependentStructures(b,removed);
        if(!b.activeN){b.destroyed=true;continue;}
        detachStaticIslands(b,removed,context);
        if(b.integrity)queueIntegrity(b,0.08);
      }else{
        if(!b.activeN){removeDynamicBody(b,false);continue;}
        splitDynamicBody(b,removed,context);
        if(!b.removed&&b.massDirty)prepareDynamicAfterEdit(b);
      }
    }
  }
  function prepareDynamicAfterEdit(b){
    if(b.activeN<=TINY_BODY_VOXELS){removeDynamicBody(b,true);return;}
    computeMassProperties(b);
    wakeBody(b);
  }
  function wakeRemovedVoxels(st,removed){
    if(!removed.length)return;
    let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;
    for(const i of removed){
      const x=i%st.nx,z=((i/st.nx)|0)%st.nz,y=(i/st.layer)|0;
      minX=min(minX,x);maxX=max(maxX,x);minY=min(minY,y);maxY=max(maxY,y);
      minZ=min(minZ,z);maxZ=max(maxZ,z);
    }
    wakeRemovedBounds(st,minX,minY,minZ,maxX,maxY,maxZ);
  }
  function wakeRemovedBounds(st,minX,minY,minZ,maxX,maxY,maxZ){
    const vs=st.vs,o=st.origin;
    wakeRegion(o.x+minX*vs-WAKE_MARGIN,o.y+minY*vs-WAKE_MARGIN,o.z+minZ*vs-WAKE_MARGIN,
      o.x+(maxX+1)*vs+WAKE_MARGIN,o.y+(maxY+1)*vs+WAKE_MARGIN,o.z+(maxZ+1)*vs+WAKE_MARGIN,null);
    wakeDebrisRegion(o.x+minX*vs-0.2,o.y+minY*vs-0.2,o.z+minZ*vs-0.2,
      o.x+(maxX+1)*vs+0.2,o.y+(maxY+1)*vs+0.4,o.z+(maxZ+1)*vs+0.2);
  }
  /* Another structure resting on removed voxels (a tier, a crate on a slab)
     re-validates the bottom-layer cells that stood on them. */
  function checkDependentStructures(st,removed,connectedBounds){
    if(!removed.length||structures.length<2)return;
    const vs=st.vs,o=st.origin;
    // Look only at potential bearing planes. A tower has tens of thousands
    // of cells, but only the course under another grid can support its base.
    for(const other of structures){
      if(other===st||other.anchorBase||!other.activeN||
         other.minX>=st.maxX||other.maxX<=st.minX||other.minZ>=st.maxZ||other.maxZ<=st.minZ)continue;
      const probeY=other.origin.y-min(0.05,other.vs*0.25);
      const y=floor((probeY-o.y)/vs);
      if(y<0||y>=st.ny)continue;
      const first=y*st.layer,last=first+st.layer;
      if(removed.length>other.layer){
        // Recheck the whole base once for bulk releases, including props
        // with a finer voxel pitch than their supporting slab.
        // A flood-filled island crosses every course between its extrema.
        if(connectedBounds){
          if(y>=connectedBounds.minY&&y<=connectedBounds.maxY){
            other.pendingSeeds=bottomSeeds(other);dependentQueue.add(other);
          }
          continue;
        }
        for(let k=0;k<removed.length;k++){
          const i=removed[k];if(i<first||i>=last)continue;
          other.pendingSeeds=bottomSeeds(other);
          dependentQueue.add(other);break;
        }
        continue;
      }
      const span=Math.ceil(vs/other.vs);
      for(const i of removed){
        if(i<first||i>=last)continue;
        const x=i%st.nx,z=((i/st.nx)|0)%st.nz;
        const ox=floor((o.x+(x+0.5)*vs-other.origin.x)/other.vs);
        const oz=floor((o.z+(z+0.5)*vs-other.origin.z)/other.vs);
        for(let cz=max(0,oz-span);cz<=min(other.nz-1,oz+span);cz++)
          for(let cx=max(0,ox-span);cx<=min(other.nx-1,ox+span);cx++){
            const ci=cz*other.nx+cx;
            if(!other.vox[ci])continue;
            (other.pendingSeeds||(other.pendingSeeds=[])).push(ci);
            dependentQueue.add(other);
          }
      }
    }
  }
  const dependentQueue=new Set();
  function processDependentStructures(){
    if(!dependentQueue.size)return;
    const list=Array.from(dependentQueue);dependentQueue.clear();
    for(const st of list){
      const seeds=st.pendingSeeds||[];st.pendingSeeds=null;
      if(st.activeN&&seeds.length)detachStaticIslands(st,seeds,null,true);
    }
  }

  /* ---------------------------------------------------------------------
     Connectivity. A static island must reach an anchor voxel: the bottom
     layer of a ground-anchored structure, or a bottom voxel resting on the
     ground or another static structure. The search is best-first toward
     y=0, so a supported wall terminates in roughly its height in steps
     while a detached piece is explored exactly once. */
  let searchHeads=new Int32Array(128);
  let searchList=new Int32Array(4096),searchNext=new Int32Array(4096);
  function reserveSearch(n,ny){
    if(searchList.length<n){
      searchList=new Int32Array(n);searchNext=new Int32Array(n);
    }
    if(searchHeads.length<ny)searchHeads=new Int32Array(ny);
  }
  function ensureMark(b){if(!b.mark)b.mark=new Uint32Array(b.count);}
  let markEpoch=1;
  function nextMarkEpoch(){
    markEpoch+=2;
    if(markEpoch>4294967000){
      markEpoch=1;
      for(const b of structures)if(b.mark)b.mark.fill(0);
      for(const b of dynamicBodies)if(b.mark)b.mark.fill(0);
    }
    return markEpoch;
  }
  function bottomAnchored(st,x,z){
    if(st.anchorBase)return true;
    if(st.origin.y<=groundY+0.06)return true;
    const vs=st.vs;
    const wx=st.origin.x+(x+0.5)*vs,wz=st.origin.z+(z+0.5)*vs,wy=st.origin.y-Math.min(0.05,vs*0.25);
    return staticSolidAt(wx,wy,wz,st);
  }
  function detachStaticIslands(st,seedsFrom,context,seedsAreVoxels){
    ensureMark(st);
    const vox=st.vox,nx=st.nx,ny=st.ny,nz=st.nz,layer=st.layer,mark=st.mark;
    const base=nextMarkEpoch();
    /* mark: base = visited by an anchored search; base+1 = detached. */
    reserveSearch(st.activeN,ny);
    const islands=[];
    const visitSeed=seed=>{
      if(!vox[seed]||mark[seed]===base||mark[seed]===base+1)return;
      // One stack per height, linked by offsets into the visited list.
      // Pushing down a course takes priority without rescanning the grid.
      searchHeads.fill(-1,0,ny);
      const tag=base+1;
      let level=(seed/layer)|0,count=1;
      searchList[0]=seed;searchNext[0]=-1;searchHeads[level]=0;
      mark[seed]=tag;
      let anchored=false;
      while(level<ny){
        const head=searchHeads[level];
        if(head<0){level++;continue;}
        const i=searchList[head],x=i%nx,z=((i/nx)|0)%nz,y=level;
        searchHeads[y]=searchNext[head];
        if(y===0&&bottomAnchored(st,x,z)){anchored=true;break;}
        for(let n=0;n<6;n++){
          let j;
          if(n===0){if(y===0)continue;j=i-layer;}
          else if(n===1){if(x===0)continue;j=i-1;}
          else if(n===2){if(x===nx-1)continue;j=i+1;}
          else if(n===3){if(z===0)continue;j=i-nx;}
          else if(n===4){if(z===nz-1)continue;j=i+nx;}
          else{if(y===ny-1)continue;j=i+layer;}
          if(!vox[j])continue;
          const mj=mark[j];
          if(mj===base){anchored=true;break;}
          if(mj===tag)continue;
          const row=n===0?y-1:n===5?y+1:y;
          mark[j]=tag;
          searchList[count]=j;searchNext[count]=searchHeads[row];
          searchHeads[row]=count++;
          if(row<level)level=row;
        }
        if(anchored)break;
      }
      if(anchored){
        for(let k=0;k<count;k++)mark[searchList[k]]=base;
        return;
      }
      islands.push(searchList.slice(0,count));
    };
    for(const r of seedsFrom){
      if(seedsAreVoxels){visitSeed(r);continue;}
      const x=r%nx,z=((r/nx)|0)%nz,y=(r/layer)|0;
      if(x>0)visitSeed(r-1);if(x<nx-1)visitSeed(r+1);
      if(z>0)visitSeed(r-nx);if(z<nz-1)visitSeed(r+nx);
      if(y>0)visitSeed(r-layer);if(y<ny-1)visitSeed(r+layer);
    }
    // With just one detached component, the search tag also identifies
    // every cell that can be copied out in a contiguous slab.
    for(const island of islands)releaseIsland(st,island,context,true,islands.length===1?base+1:0);
    // A dependent may release outside processEdits. Its old colliders must
    // disappear before the character or a vehicle queries the next tick.
    if(islands.length){
      flushCollision(st);
      if(!st.activeN)st.destroyed=true;
      else if(st.integrity)queueIntegrity(st,0.08);
    }
  }
  // In a connected grid every remaining component must touch the cut.
  // For a local impact, prove all those neighbours still meet by searching
  // out from one of them. If the proof gets expensive or the body was not
  // known to be connected, use the full ordered split below.
  const adjacent=new Int32Array(6);
  function adjacentCells(i,nx,nz,layer,count){
    const x=i%nx,z=((i/nx)|0)%nz;
    let n=0;
    if(x>0)adjacent[n++]=i-1;
    if(x+1<nx)adjacent[n++]=i+1;
    if(z>0)adjacent[n++]=i-nx;
    if(z+1<nz)adjacent[n++]=i+nx;
    if(i>=layer)adjacent[n++]=i-layer;
    if(i+layer<count)adjacent[n++]=i+layer;
    return n;
  }
  function cutStillConnected(b,removed){
    const {vox,mark,nx,nz,layer}=b,tag=nextMarkEpoch(),target=tag+1;
    let left=0,first=0;
    for(const i of removed){
      const count=adjacentCells(i,nx,nz,layer,vox.length);
      for(let n=0;n<count;n++){
        const j=adjacent[n];
        if(!vox[j]||mark[j]===target)continue;
        mark[j]=target;first=j;left++;
      }
    }
    if(left<=1)return true;
    let head=0,tail=1;
    splitStack[0]=first;mark[first]=tag;left--;
    const limit=min(2048,b.activeN>>3);
    while(head<tail&&head<limit){
      const count=adjacentCells(splitStack[head++],nx,nz,layer,vox.length);
      for(let n=0;n<count;n++){
        const j=adjacent[n];
        if(!vox[j]||mark[j]===tag)continue;
        if(mark[j]===target&&--left===0)return true;
        mark[j]=tag;splitStack[tail++]=j;
      }
    }
    return false;
  }
  // A large collapse typically sheds a few chips from one connected
  // section. Flood 32 Z neighbours at a time to identify that section.
  // Only a strict majority can be skipped: equal-size pieces must still
  // follow the ordinary seed order. The remaining bits are the exact
  // complement, including isolated cells, for the ordered floods below.
  let cutRows=new Int32Array(4096);
  function findMajority(b,occupied=b.occupied){
    const {nx,ny,nz,vox,indexCount,activeN}=b;
    if(nz>32||activeN<2048||nx*ny>activeN)return -1;
    const rows=nx*ny;
    if(cutRows.length<rows)cutRows=new Int32Array(rows);
    const bits=cutRows;
    bits.fill(0,0,rows);
    let seed=-1,seedBit=0,row=-nx,base=0,bit=0;
    for(let k=0;k<indexCount;k++){
      const i=occupied[k];if(!vox[i])continue;
      if(i>=row+nx){
        const line=(i/nx)|0,y=(line/nz)|0;
        row=line*nx;base=y*nx-row;bit=1<<(line-y*nz);
      }
      const r=base+i;
      bits[r]|=bit;
      if(seed<0||k===(indexCount>>1)){seed=r;seedBit=bit;}
    }
    if(seed<0)return -1;
    // Grow within a row, then propagate the reached Z coordinates to
    // its four adjacent rows. Each push consumes at least one new voxel.
    let head=0,tail=1;
    splitStack[0]=seed;componentCells[0]=seedBit;
    bits[seed]^=seedBit;
    while(head<tail){
      const r=splitStack[head];
      let mask=componentCells[head++];
      const available=bits[r]|mask;
      for(;;){
        const next=(mask|(mask<<1)|(mask>>>1))&available;
        if(next===mask)break;
        mask=next;
      }
      bits[r]&=~mask;
      const x=r%nx;
      // Most neighbouring rows have already been visited. Test their
      // remaining bits directly before adding anything to the frontier.
      let next;
      if(x&&(next=bits[r-1]&mask)){
        bits[r-1]^=next;splitStack[tail]=r-1;componentCells[tail++]=next;
      }
      if(x+1<nx&&(next=bits[r+1]&mask)){
        bits[r+1]^=next;splitStack[tail]=r+1;componentCells[tail++]=next;
      }
      if(r>=nx&&(next=bits[r-nx]&mask)){
        bits[r-nx]^=next;splitStack[tail]=r-nx;componentCells[tail++]=next;
      }
      if(r+nx<rows&&(next=bits[r+nx]&mask)){
        bits[r+nx]^=next;splitStack[tail]=r+nx;componentCells[tail++]=next;
      }
    }
    let left=0;
    for(let r=0;r<rows;r++)for(let v=bits[r];v;v&=v-1)left++;
    return left*2<activeN?left:-1;
  }
  function outsideMajority(b,i){
    const y=(i/b.layer)|0,z=((i-y*b.layer)/b.nx)|0;
    return cutRows[y*b.nx+i%b.nx]&(1<<z);
  }
  /* Dynamic bodies split into their connected components; the largest keeps
     the body identity, the rest become new bodies with the same motion. */
  function splitDynamicBody(b,removed,context){
    const {vox,nx,ny,nz,layer}=b;
    reserveFlood(b.activeN);
    if(b.activeN>=1024&&removed.length<=96&&b.connectedCells===b.activeN+removed.length){
      ensureMark(b);
      if(cutStillConnected(b,removed)){b.connectedCells=b.activeN;return;}
    }
    const left=b.connectedCells===b.activeN+removed.length?findMajority(b):-1;
    if(left===0){b.connectedCells=b.activeN;return;}
    ensureMark(b);
    const mark=b.mark,components=[];
    const base=nextMarkEpoch();
    let used=0;
    const flood=seed=>{
      if(!vox[seed]||mark[seed]===base||(left>0&&!outsideMajority(b,seed)))return;
      const start=used;
      used=collectConnected(b,seed,base,start,true);
      components.push(componentCells.subarray(start,used));
    };
    for(const r of removed){
      const x=r%nx,z=((r/nx)|0)%nz,y=(r/layer)|0;
      if(x>0)flood(r-1);if(x<nx-1)flood(r+1);
      if(z>0)flood(r-nx);if(z<nz-1)flood(r+nx);
      if(y>0)flood(r-layer);if(y<ny-1)flood(r+layer);
      if(used===left)break;
      if(used===b.activeN&&components.length===1){b.connectedCells=used;return;}
    }
    if(components.length<=1&&(!components.length||components[0].length===b.activeN))return;
    components.sort((a,c)=>c.length-a.length);
    let keep=0;
    const total=components.reduce((n,c)=>n+c.length,0);
    /* Voxels not reached from any seed form the untouched remainder. */
    if(total<b.activeN)keep=-1;
    for(let k=0;k<components.length;k++){
      if(k===keep)continue;
      releaseIsland(b,components[k],context,true);
    }
    if(keep===0||used===left)b.connectedCells=b.activeN;
  }
  let splitStack=new Int32Array(4096),componentCells=new Int32Array(4096);

  function reserveFlood(n){
    if(componentCells.length>=n)return;
    splitStack=new Int32Array(n);
    componentCells=new Int32Array(n);
  }
  // Reuse a single frontier for impact splits and Voronoi fragments.
  // Preserve depth-first edit order and breadth-first fracture order so
  // equal-sized pieces and tiny chips keep their deterministic identities.
  function collectConnected(b,seed,epoch,used,depthFirst){
    const {vox,mark,nx,count,layer}=b;
    let head=0,tail=1;
    splitStack[0]=seed;mark[seed]=epoch;
    while(head<tail){
      const i=splitStack[depthFirst?--tail:head++];
      componentCells[used++]=i;
      const x=i%nx,plane=i%layer;
      let j=i-1;
      if(x&&vox[j]&&mark[j]!==epoch){mark[j]=epoch;splitStack[tail++]=j;}
      j=i+1;
      if(x+1<nx&&vox[j]&&mark[j]!==epoch){mark[j]=epoch;splitStack[tail++]=j;}
      j=i-nx;
      if(plane>=nx&&vox[j]&&mark[j]!==epoch){mark[j]=epoch;splitStack[tail++]=j;}
      j=i+nx;
      if(plane+nx<layer&&vox[j]&&mark[j]!==epoch){mark[j]=epoch;splitStack[tail++]=j;}
      j=i-layer;
      if(i>=layer&&vox[j]&&mark[j]!==epoch){mark[j]=epoch;splitStack[tail++]=j;}
      j=i+layer;
      if(i+layer<count&&vox[j]&&mark[j]!==epoch){mark[j]=epoch;splitStack[tail++]=j;}
    }
    return used;
  }

  // A clean chunk can move between the two groups without touching a GPU
  // buffer. Include the one-cell AO halo: if any of it stayed behind, the
  // newly exposed surfaces and shadows must be rebuilt on both bodies.
  function transferRenderChunks(src,b,dirty){
    const size=RENDER_CHUNK,movedBatches=[];
    // A falling piece can fracture again. Index its parent's chunk grid
    // relative to that grid's first boundary in the original lattice.
    const dx=((b.ox-src.ox+src.rx)/size)|0,dy=((b.oy-src.oy+src.ry)/size)|0;
    const dz=((b.oz-src.oz+src.rz)/size)|0;
    for(let ci=0;ci<b.renderChunks.length;ci++){
      const x=dx+ci%b.rcx,y=dy+((ci/(b.rcx*b.rcz))|0),z=dz+(((ci/b.rcx)|0)%b.rcz);
      const si=(y*src.rcz+z)*src.rcx+x;
      const x0=x*size-src.rx,y0=y*size-src.ry,z0=z*size-src.rz;
      if(src.activeN&&chunkOccupied(src,x0,y0,z0,1)){
        // No inherited geometry here. Empty child chunks need no mesh.
        if(!chunkOccupied(b,x0+src.ox-b.ox,y0+src.oy-b.oy,z0+src.oz-b.oz,0))
          b.renderDirtyFlags[ci]=0;
        continue;
      }
      const entry=src.renderChunks[si];
      // Carry the previous frame's geometry across a pending edit as
      // well. Only the moving copy will need to rebuild that chunk.
      src.renderDirtyFlags[si]=0;
      b.renderDirtyFlags[ci]=dirty[si];
      src.renderChunks[si]=null;
      if(!entry)continue;
      b.renderChunks[ci]=entry;entry.owner=b;
      if(entry.batch){
        if(entry.batch.moved++===0)movedBatches.push(entry.batch);
      }else if(entry.opaque){entry.opaque.material=voxelMaterial;b.inner.add(entry.opaque);}
      if(entry.glass){
        windowEdits.add(src);windowEdits.add(b);
        entry.glass.visible=true;b.inner.add(entry.glass);
      }
    }
    for(const batch of movedBatches){
      if(batch.moved!==batch.parts.length)unpackBatch(batch);
      else{
        batch.moved=0;
        batch.mesh.material=voxelMaterial;
        b.inner.add(batch.mesh);
      }
    }
  }
  function chunkOccupied(b,xStart,yStart,zStart,halo){
    const s=RENDER_CHUNK,x0=max(0,xStart-halo),x1=min(b.nx,xStart+s+halo);
    const y0=max(0,yStart-halo),y1=min(b.ny,yStart+s+halo);
    const z0=max(0,zStart-halo),z1=min(b.nz,zStart+s+halo);
    if(y0*b.layer>=b.occupiedEnd)return false;
    for(let y=y0;y<y1;y++)for(let z=z0;z<z1;z++){
      let i=(y*b.nz+z)*b.nx+x0;
      for(let x=x0;x<x1;x++)if(b.vox[i++])return true;
    }
    return false;
  }
  function emptyStaticGrid(st){
    st.vox.fill(0);st.activeN=0;st.damaged=st.destroyed=true;
    st.tint=st.dmg=null;
    if(st.integrity){
      const I=st.integrity;
      I.mass.fill(0);I.total=0;I.bondX.fill(0);I.bondY.fill(0);I.bondZ.fill(0);
    }
    topologyRevision=(topologyRevision+1)>>>0||1;
    for(let ci=0;ci<st.collisionChunks.length;ci++)rebuildCollisionChunk(st,ci);
    st.collisionDirty.length=0;
    for(let ci=0;ci<st.renderChunks.length;ci++)markRenderChunk(st,ci);
  }

  function remainingEnd(vox,end){
    while(end&&!vox[end-1])end--;
    return end;
  }
  function removeLargeSection(st,cells,x0,y0,z0,x1,y1,z1,slab,tag){
    // A tower leaving only its foundations is cheaper to account for
    // from the remaining material. Preserve designed strengths and timers.
    const vox=st.vox,tint=st.tint,dmg=st.dmg;
    if(slab>=0){
      for(let i=y0*st.layer;i<slab;i++){
        if(st.mark[i]!==tag)continue;
        vox[i]=0;
        if(tint)tint[i]=0;
        if(dmg)dmg[i]=0;
      }
      vox.fill(0,slab);
      if(tint)tint.fill(0,slab);
      if(dmg)dmg.fill(0,slab);
      st.occupiedEnd=slab;
    }else for(let k=0;k<cells.length;k++){
      const i=cells[k];vox[i]=0;
      if(tint)tint[i]=0;
      if(dmg)dmg[i]=0;
    }
    st.damaged=true;st.activeN-=cells.length;
    topologyRevision=(topologyRevision+cells.length)>>>0||1;
    // Intact foundations often occupy just one or two rows. The grid
    // never grows, so subsequent scans can skip all the empty floors.
    const end=remainingEnd(vox,st.occupiedEnd);
    st.occupiedEnd=end;
    // Only narrow exact solid tests. Blast pressure, support discovery
    // and wake propagation still need the original volume, including air.
    st.solidTop=min(st.maxY,st.origin.y+Math.ceil(end/st.layer)*st.vs+1e-7);
    if(st.integrity)sumIntegrity(st);
    const c=COLLISION_CHUNK;
    for(let y=floor(y0/c);y<=floor(y1/c);y++)for(let z=floor(z0/c);z<=floor(z1/c);z++)
      for(let x=floor(x0/c);x<=floor(x1/c);x++){
        const ci=(y*st.ccz+z)*st.ccx+x;
        if(st.collisionDirtyFlags[ci])continue;
        st.collisionDirtyFlags[ci]=1;st.collisionDirty.push(ci);
      }
    markRenderBox(st,x0,y0,z0,x1,y1,z1);
  }
  function islandBounds(src,cells){
    const {nx,nz,layer}=src;
    let minX=Infinity,minI=Infinity,minZ=Infinity,maxX=-1,maxI=-1,maxZ=-1;
    for(let k=0;k<cells.length;k++){
      const i=cells[k];
      if(i<minI)minI=i;if(i>maxI)maxI=i;
      if(minX===0&&minZ===0&&maxX===nx-1&&maxZ===nz-1)continue;
      const x=i%nx,z=((i/nx)|0)%nz;
      if(x<minX)minX=x;if(x>maxX)maxX=x;if(z<minZ)minZ=z;if(z>maxZ)maxZ=z;
    }
    return {minX,minY:(minI/layer)|0,minZ,maxX,maxY:(maxI/layer)|0,maxZ};
  }
  // On a full-width break a few anchored piers can extend above
  // the lowest falling wall. Inspect only the shared courses. Once all
  // retained cells are accounted for, the rest belongs to this section.
  function slabStart(st,first,remaining,tag){
    if(!remaining)return first;
    for(let i=0;i<first;i++)if(st.vox[i]&&--remaining===0)return first;
    if(tag){
      const end=min(st.occupiedEnd,first+4*st.layer);
      for(let i=first;i<end;i++)if(st.vox[i]&&st.mark[i]!==tag&&--remaining===0)return i+1;
    }
    return -1;
  }
  function copyIsland(src,b,cells,minX,minY,minZ,slab,tag){
    const {nx,nz,layer}=src,bx=b.nx,bz=b.nz,hasTint=!!src.tint,hasDmg=!!src.dmg;
    if(slab>=0){
      const start=minY*layer,end=start+b.count;
      for(let i=start;i<slab&&i<end;i++){
        if(src.mark[i]!==tag)continue;
        b.vox[i-start]=src.vox[i];
        if(hasTint)b.tint[i-start]=src.tint[i];
        if(hasDmg)b.dmg[i-start]=src.dmg[i];
      }
      if(slab>=end)return;
      b.vox.set(src.vox.subarray(slab,end),slab-start);
      if(hasTint)b.tint.set(src.tint.subarray(slab,end),slab-start);
      if(hasDmg)b.dmg.set(src.dmg.subarray(slab,end),slab-start);
    }else if(nx===bx&&nz===bz){
      // A complete storey keeps the same strides even when a footing
      // or another island remains in the source.
      const offset=minY*layer;
      for(let k=0;k<cells.length;k++){
        const i=cells[k],j=i-offset;
        b.vox[j]=src.vox[i];
        if(hasTint)b.tint[j]=src.tint[i];
        if(hasDmg)b.dmg[j]=src.dmg[i];
      }
    }else{
      // Translate a run with one offset. Floods can revisit earlier rows.
      let row=-nx,offset=0;
      for(let k=0;k<cells.length;k++){
        const i=cells[k];
        if(i<row||i>=row+nx){
          const line=(i/nx)|0,y=(line/nz)|0,z=line-y*nz;
          row=line*nx;
          offset=((y-minY)*bz+z-minZ)*bx-minX-row;
        }
        const j=i+offset;
        b.vox[j]=src.vox[i];
        if(hasTint)b.tint[j]=src.tint[i];
        if(hasDmg)b.dmg[j]=src.dmg[i];
      }
    }
  }
  // Fracture partitions are sorted. Transfer the payload and record the
  // translated indices in one pass. Both grids use the same X/Z/Y order.
  function movePartition(cells,nx,nz,src,tint,dmg,out,dest,destTint,destDmg,bx,bz,minX,minY,minZ){
    let row=-nx,offset=0;
    for(let k=0;k<cells.length;k++){
      const i=cells[k];
      if(i>=row+nx){
        const line=(i/nx)|0,y=(line/nz)|0;
        row=line*nx;
        offset=((y-minY)*bz+line-y*nz-minZ)*bx-minX-row;
      }
      const j=out[k]=i+offset;
      dest[j]=src[i];src[i]=0;
      if(tint){destTint[j]=tint[i];tint[i]=0;}
      if(dmg){destDmg[j]=dmg[i];dmg[i]=0;}
    }
  }
  /* Copy an island of voxels out of a body into a new dynamic body. Every
     voxel keeps its world pose; velocity is the parent's rigid motion. */
  function releaseIsland(src,cells,context,connected=false,tag=0,ordered=false){
    const count=cells.length;
    if(!count)return null;
    const {nx,nz,layer}=src;
    const whole=src.isStatic&&count===src.activeN;
    const bounds=src.isStatic&&connected?islandBounds(src,cells):null;
    if(src.isStatic)checkDependentStructures(src,cells,bounds);
    if(count<=TINY_BODY_VOXELS||(dynamicBodies.length>=MAX_BODIES&&count<=24)){
      if(src.isStatic)wakeRemovedVoxels(src,cells);
      for(const i of cells){
        voxelWorldCenter(src,i,tmpA);
        pointVelocity(src,tmpA,tmpB);
        if(context&&context.center)addBlastVelocity(tmpA,tmpB,context);
        spawnVoxelDebris(src,i,tmpA,tmpB,1,1);
        if(!whole)detachVoxelSilently(src,i);
      }
      if(whole)emptyStaticGrid(src);
      return null;
    }
    const {minX,minY,minZ,maxX,maxY,maxZ}=bounds||islandBounds(src,cells);
    if(src.isStatic)wakeRemovedBounds(src,minX,minY,minZ,maxX,maxY,maxZ);
    const bx=maxX-minX+1,by=maxY-minY+1,bz=maxZ-minZ+1;
    const b=createBody(bx,by,bz,src.vs,false);
    b.ox=src.ox+minX;b.oy=src.oy+minY;b.oz=src.oz+minZ;
    b.materialKind=src.materialKind;b.dObj=src.dObj;
    if(src.explosive)b.explosive=src.explosive;
    b.fractureCooldown=0;
    b.alignChunks=whole||((src.isStatic||src.alignChunks)&&count>=1024);
    const dirty=b.alignChunks?src.renderDirtyFlags.slice():null;
    const hasTint=!!src.tint,hasDmg=!!src.dmg;
    if(hasTint)b.tint=new Uint8Array(b.count);
    if(hasDmg)b.dmg=new Uint8Array(b.count);
    const large=src.isStatic&&count>=1024&&count>src.activeN*0.6;
    const slab=(large||whole)&&nx===bx&&nz===bz?slabStart(src,minY*layer,src.activeN-count,tag):-1;
    // A stable fracture partition is already in lattice order. Translation
    // preserves it, so mass integration can use the copy's indices directly.
    const moved=ordered&&!src.isStatic&&count>=1024;
    if(moved){
      b.occupied=new Int32Array(count);b.indexCount=count;
      movePartition(cells,nx,nz,src.vox,src.tint,src.dmg,b.occupied,b.vox,b.tint,b.dmg,bx,bz,minX,minY,minZ);
    }else copyIsland(src,b,cells,minX,minY,minZ,slab,tag);
    b.activeN=count;
    if(connected)b.connectedCells=count;
    // Burning timber keeps its burn age and spread timers as it falls.
    if(src.fireCount)for(const fire of fires){
      if(fire.body!==src)continue;
      const i=fire.index,x=i%nx-minX,y=((i/layer)|0)-minY,z=((i/nx)|0)%nz-minZ;
      if(x<0||y<0||z<0||x>=bx||y>=by||z>=bz)continue;
      const j=(y*bz+z)*bx+x;
      if(!b.vox[j])continue;
      fireKeys.delete(fire.key);
      fire.body=b;fire.index=j;fire.key=fireKey(b,j);
      fireKeys.add(fire.key);src.fireCount--;b.fireCount++;
    }
    computeMassProperties(b);
    /* World pose: the new grid corner sits at src lattice (min) in src frame. */
    const vs=src.vs;
    const lx=b.com.x+minX*vs,ly=b.com.y+minY*vs,lz=b.com.z+minZ*vs;
    if(src.isStatic){
      b.pos.set(src.origin.x+lx,src.origin.y+ly,src.origin.z+lz);
      b.q.identity();
    }else{
      bodyWorldPoint(src,lx,ly,lz,b.pos);
      b.q.copy(src.q);
      pointVelocity(src,b.pos,b.vel);
      b.angVel.copy(src.angVel);
    }
    const dustColor=src.isStatic&&count>600?dustColorFor(src,cells[0]):null;
    if(whole)emptyStaticGrid(src);
    else if(large)removeLargeSection(src,cells,minX,minY,minZ,maxX,maxY,maxZ,slab,tag);
    else if(!src.isStatic&&count>=1024){
      // A large moving section has no static collision or integrity grid.
      // Invalidate its render neighbourhood once for the entire cut.
      const {vox,tint,dmg}=src;
      if(!moved)for(let k=0;k<count;k++){
        const i=cells[k];vox[i]=0;
        if(tint)tint[i]=0;
        if(dmg)dmg[i]=0;
      }
      src.activeN-=count;src.damaged=src.massDirty=src.pointsDirty=true;
      markRenderBox(src,minX,minY,minZ,maxX,maxY,maxZ,b);
    }else for(let k=0;k<count;k++)detachVoxelSilently(src,cells[k]);
    if(src.isStatic)seedTopple(b,src,bx,by,bz);
    if(src.isStatic&&count>600&&!src.propRelease){
      tmpA.set(b.pos.x,src.origin.y+minY*vs,b.pos.z);
      emitCollapseDust(tmpA,Math.min(6,Math.cbrt(count)*0.4),dustColor);
    }
    registerDynamicBody(b,src.isStatic?src:src.st);
    if(dirty&&!b.removed)transferRenderChunks(src,b,dirty);
    if(context&&context.center&&!context.deferImpulse)applyBlastToBody(b,context);
    wakeBody(b);
    return b;
  }
  /* A tall, slender section released upright sits in unstable equilibrium
     that an exact solver would preserve forever. Seed the imperfection a
     real wall has: a small spin that tips its top away from the building,
     which gravity then amplifies like an inverted pendulum. */
  function seedTopple(b,src,bx,by,bz){
    const vs=b.vs,height=by*vs,base=Math.min(bx,bz)*vs;
    const aspect=height/Math.max(vs,base);
    if(height<2||aspect<2.5)return;
    let ox=b.pos.x-(src.origin.x+src.nx*vs*0.5),oz=b.pos.z-(src.origin.z+src.nz*vs*0.5);
    let l=Math.hypot(ox,oz);
    if(l<1e-3){const a=hash01(b.id*131)*Math.PI*2;ox=Math.cos(a);oz=Math.sin(a);l=1;}
    ox/=l;oz/=l;
    /* Tip about the axis that moves the top outward: up x outward. */
    const spin=0.16+0.2*Math.min(1,(aspect-2.5)/5);
    b.angVel.x+=oz*spin;b.angVel.z-=ox*spin;
  }
  /* Remove a voxel that has moved into another body: no debris. */
  function detachVoxelSilently(b,i){
    const p=b.vox[i];if(!p)return;
    const nx=b.nx,nz=b.nz,x=i%nx,z=((i/nx)|0)%nz,y=(i/b.layer)|0;
    if(b.integrity)weakenIntegrity(b,i,x,y,z,255);
    b.vox[i]=0;b.activeN--;b.damaged=true;
    if(b.tint)b.tint[i]=0;if(b.dmg)b.dmg[i]=0;
    markRenderAround(b,x,y,z);
    if(b.isStatic){markCollisionAround(b,x,y,z);topologyRevision=(topologyRevision+1)>>>0||1;}
    else{b.massDirty=true;b.pointsDirty=true;}
    // A detached component is already disconnected. Its neighbours do
    // not need a second flood; arbitrary fracture cuts supply their seeds.
  }
  function pointVelocity(b,p,out){
    if(b.isStatic||b.removed)return out.set(0,0,0);
    const rx=p.x-b.pos.x,ry=p.y-b.pos.y,rz=p.z-b.pos.z,w=b.angVel;
    return out.set(b.vel.x+w.y*rz-w.z*ry,b.vel.y+w.z*rx-w.x*rz,b.vel.z+w.x*ry-w.y*rx);
  }

  /* ---------------------------------------------------------------------
     Structural integrity. Each static structure keeps 4^3-voxel blocks with
     their mass and the summed bond strength across every block face. Loads
     flow from each block toward the anchors along a cheapest-path tree that
     prefers vertical bearing over cantilevers and tension. A bond carrying
     more than its capacity crumbles at its interface, and the regular
     connectivity pass then releases whatever lost its support. */
  /* Bonds are designed when a structure is registered: each carries
     max(material capacity, intact load * DESIGN_SAFETY). An intact building
     therefore always stands, and only load redistributed by real damage can
     exceed a member's capacity. */
  const LATERAL_CAPACITY=0.32,TENSION_CAPACITY=0.16,DESIGN_SAFETY=2.6;
  /* A shared face can carry only the area left on its weaker side.
     Integrate from the current damage to "end" for both incremental
     losses and a full count of the remaining capacity (end = 255). */
  function pairBond(st,i,j,end=255){
    const {vox,dmg,vs}=st;
    const strength=min(kindBond[palKind[vox[i]]],kindBond[palKind[vox[j]]])*vs*vs;
    if(!dmg)return strength;
    return strength*max(0,end-max(dmg[i],dmg[j]))/255;
  }
  function initIntegrity(st){
    const B=INTEGRITY_BLOCK;
    const bnx=Math.ceil(st.nx/B),bny=Math.ceil(st.ny/B),bnz=Math.ceil(st.nz/B),nb=bnx*bny*bnz;
    const I={bnx,bny,bnz,nb,mass:new Float32Array(nb),bondX:new Float64Array(nb),
      bondY:new Float64Array(nb),bondZ:new Float64Array(nb),dist:new Float32Array(nb),
      load:new Float32Array(nb),order:new Int32Array(nb),ratio:0,timer:0,queued:false,
      cooldown:0,failures:0,total:0,designX:new Float32Array(nb),designY:new Float32Array(nb),
      designZ:new Float32Array(nb),designing:false,external:new Float32Array(bnx*bnz)};
    st.integrity=I;
    sumIntegrity(st);
  }
  function sumIntegrity(st){
    const I=st.integrity,{bnx,bnz}=I,B=INTEGRITY_BLOCK;
    I.mass.fill(0);I.total=0;I.bondX.fill(0);I.bondY.fill(0);I.bondZ.fill(0);
    const vox=st.vox,nx=st.nx,ny=st.ny,nz=st.nz,layer=st.layer,vs=st.vs,vol=vs*vs*vs;
    for(let y=0;y*layer<st.occupiedEnd;y++)for(let z=0;z<nz;z++)for(let x=0;x<nx;x++){
      const i=(y*nz+z)*nx+x,p=vox[i];if(!p)continue;
      const bi=(((y/B)|0)*bnz+((z/B)|0))*bnx+((x/B)|0);
      I.mass[bi]+=kindDensity[palKind[p]]*vol;I.total+=kindDensity[palKind[p]]*vol;
      if(x%B===B-1&&x+1<nx&&vox[i+1])I.bondX[bi]+=pairBond(st,i,i+1);
      if(y%B===B-1&&y+1<ny&&vox[i+layer])I.bondY[bi]+=pairBond(st,i,i+layer);
      if(z%B===B-1&&z+1<nz&&vox[i+nx])I.bondZ[bi]+=pairBond(st,i,i+nx);
    }
  }
  function reduceBond(st,i,j,end,bonds,slot){
    const loss=pairBond(st,i,j,end);
    const remaining=bonds[slot]-loss;
    // Roundoff on the last cut must not leave a phantom load path.
    bonds[slot]=remaining<1e-6?0:remaining;
    return loss;
  }
  function weakenIntegrity(st,i,x,y,z,end){
    const I=st.integrity,B=INTEGRITY_BLOCK,{vs,vox,nx,ny,nz,layer}=st;
    const bi=(((y/B)|0)*I.bnz+((z/B)|0))*I.bnx+((x/B)|0);
    if(end===255){
      const mass=kindDensity[palKind[vox[i]]]*vs*vs*vs;
      I.mass[bi]=max(0,I.mass[bi]-mass);
      I.total=max(0,I.total-mass);
    }
    let loss=0;
    if(x%B===B-1&&x+1<nx&&vox[i+1])loss+=reduceBond(st,i,i+1,end,I.bondX,bi);
    if(x%B===0&&x>0&&vox[i-1])loss+=reduceBond(st,i,i-1,end,I.bondX,bi-1);
    if(y%B===B-1&&y+1<ny&&vox[i+layer])loss+=reduceBond(st,i,i+layer,end,I.bondY,bi);
    if(y%B===0&&y>0&&vox[i-layer])loss+=reduceBond(st,i,i-layer,end,I.bondY,bi-I.bnx*I.bnz);
    if(z%B===B-1&&z+1<nz&&vox[i+nx])loss+=reduceBond(st,i,i+nx,end,I.bondZ,bi);
    if(z%B===0&&z>0&&vox[i-nx])loss+=reduceBond(st,i,i-nx,end,I.bondZ,bi-I.bnx);
    return loss;
  }
  function recordDamage(b,i,next){
    const end=min(254,floor(next));
    if(end<=b.dmg[i])return;
    const I=b.integrity;
    if(I&&weakenIntegrity(b,i,i%b.nx,(i/b.layer)|0,((i/b.nx)|0)%b.nz,end)>0){
      b.damaged=true;
      if(!I.queued||I.timer>0.08)queueIntegrity(b,0.08);
    }
    b.dmg[i]=end;
  }
  const integrityQueue=new Set();
  function queueIntegrity(st,delay){
    const I=st.integrity;if(!I)return;
    I.timer=I.queued?Math.min(I.timer,delay):delay;
    I.queued=true;integrityQueue.add(st);
  }
  const integrityBuckets=[];
  /* Anchor capacity of each bottom block: anchored bottom voxels. */
  function blockAnchored(st,I,bi){
    const B=INTEGRITY_BLOCK,bx=bi%I.bnx,bz=((bi/I.bnx)|0)%I.bnz;
    const x0=bx*B,z0=bz*B,x1=min(st.nx,x0+B),z1=min(st.nz,z0+B);
    for(let z=z0;z<z1;z++)for(let x=x0;x<x1;x++){
      if(st.vox[z*st.nx+x]&&bottomAnchored(st,x,z))return true;
    }
    return false;
  }
  function solveIntegrity(st){
    const I=st.integrity;if(!I||!st.activeN)return 0;
    const {bnx,bny,bnz,nb,mass,bondX,bondY,bondZ,dist,load,order}=I;
    const layerB=bnx*bnz;
    dist.fill(Infinity);
    for(let k=0;k<integrityBuckets.length;k++)if(integrityBuckets[k])integrityBuckets[k].length=0;
    const push=(b,d)=>{
      const k=d|0;
      if(!integrityBuckets[k])integrityBuckets[k]=[];
      integrityBuckets[k].push(b);
    };
    for(let bi=0;bi<layerB;bi++){
      if(mass[bi]>0&&blockAnchored(st,I,bi)){dist[bi]=0;push(bi,0);}
    }
    /* Dijkstra with small integer costs: bearing 1, lateral 2, hanging 4. */
    const relax=(j,bond,nd)=>{
      if(bond>0&&mass[j]>0&&nd<dist[j]){dist[j]=nd;push(j,nd);}
    };
    let reached=0;
    for(let d=0;d<integrityBuckets.length;d++){
      const bucket=integrityBuckets[d];if(!bucket)continue;
      for(let n=0;n<bucket.length;n++){
        const b=bucket[n];if(dist[b]!==d)continue;
        order[reached++]=b;
        const bx=b%bnx,bz=((b/bnx)|0)%bnz,by=(b/layerB)|0;
        if(by+1<bny)relax(b+layerB,bondY[b],d+1);
        if(by>0)relax(b-layerB,bondY[b-layerB],d+4);
        if(bx+1<bnx)relax(b+1,bondX[b],d+2);
        if(bx>0)relax(b-1,bondX[b-1],d+2);
        if(bz+1<bnz)relax(b+bnx,bondZ[b],d+2);
        if(bz>0)relax(b-bnx,bondZ[b-bnx],d+2);
      }
    }
    for(let k=0;k<reached;k++){const b=order[k];load[b]=mass[b]*GRAVITY;}
    /* Weight of structures resting on this one (upper tiers, props) and of
       loose bodies lying on its floors. */
    applySupportedLoads(st,I,load);
    applyDebrisLoads(st,I,load);
    let worst=0;
    const failures=[];
    let wsum=0;
    const cand=integrityCandidates;let cn=0;
    const consider=(d,j,bond,pref,cap,axis,dir,slot)=>{
      if(bond<=0||!(dist[j]<d))return;
      const w=bond*pref;wsum+=w;
      /* Design is a multiplier on the bond area that remains, so cutting
         part of a member reduces its capacity in proportion. */
      const design=axis===0?I.designX[slot]:axis===1?I.designY[slot]:I.designZ[slot];
      cand[cn++]=j;cand[cn++]=w;cand[cn++]=bond*cap*st.bondScale*max(1,design);
      cand[cn++]=axis;cand[cn++]=dir;cand[cn++]=slot;
    };
    for(let k=reached-1;k>=0;k--){
      const b=order[k],d=dist[b];if(d===0)continue;
      const bx=b%bnx,bz=((b/bnx)|0)%bnz,by=(b/layerB)|0;
      /* Parents: neighbours strictly closer to an anchor. */
      cn=0;wsum=0;
      if(by>0)consider(d,b-layerB,bondY[b-layerB],1,1,1,-1,b-layerB);
      if(by+1<bny)consider(d,b+layerB,bondY[b],0.25,TENSION_CAPACITY,1,1,b);
      if(bx>0)consider(d,b-1,bondX[b-1],0.55,LATERAL_CAPACITY,0,-1,b-1);
      if(bx+1<bnx)consider(d,b+1,bondX[b],0.55,LATERAL_CAPACITY,0,1,b);
      if(bz>0)consider(d,b-bnx,bondZ[b-bnx],0.55,LATERAL_CAPACITY,2,-1,b-bnx);
      if(bz+1<bnz)consider(d,b+bnx,bondZ[b],0.55,LATERAL_CAPACITY,2,1,b);
      if(wsum<=0)continue;
      const L=load[b];
      for(let c=0;c<cn;c+=6){
        const j=cand[c],share=L*cand[c+1]/wsum,capacity=cand[c+2];
        load[j]+=share;
        if(I.designing){
          const slot=cand[c+5],axis=cand[c+3];
          const factor=share*DESIGN_SAFETY/max(1e-6,capacity/max(1,
            axis===0?I.designX[slot]:axis===1?I.designY[slot]:I.designZ[slot]));
          if(axis===0){if(factor>I.designX[slot])I.designX[slot]=factor;}
          else if(axis===1){if(factor>I.designY[slot])I.designY[slot]=factor;}
          else if(factor>I.designZ[slot])I.designZ[slot]=factor;
          continue;
        }
        const ratio=share/max(1e-6,capacity);
        if(ratio>worst)worst=ratio;
        if(ratio>1)failures.push(ratio,b,j,cand[c+3],cand[c+4]);
      }
    }
    I.ratio=worst;
    if(!failures.length)return 0;
    /* Members nearest the foundation fail first: they decide what comes
       down. Others re-evaluate after the released mass has gone, giving a
       staged collapse; a gross overload breaks more members per round. */
    const ranked=[];
    for(let k=0;k<failures.length;k+=5)ranked.push(k);
    ranked.sort((a,c)=>(dist[failures[a+2]]-dist[failures[c+2]])||(failures[c]-failures[a]));
    const rounds=worst>8?10:(worst>3?6:3);
    let broken=0;
    for(let n=0;n<min(rounds,ranked.length);n++){
      const k=ranked[n];
      broken+=crumbleBond(st,failures[k+1],failures[k+2],failures[k+3],failures[k+4]);
    }
    I.failures+=broken?1:0;
    return broken;
  }
  const integrityCandidates=new Float64Array(36);
  /* Design pass: size every bond for its intact load. */
  function designIntegrity(st){
    const I=st.integrity;if(!I||st.damaged)return;
    I.designing=true;
    try{solveIntegrity(st);}finally{I.designing=false;}
    I.ratio=0;
  }
  /* Structures whose bottom rests on this one's top contribute their whole
     supported weight, spread over the top blocks under their footprint. */
  function supportedStructures(st){
    if(st.supportedVersion===structures.length)return st.supported;
    const list=[];
    const top=st.origin.y+st.ny*st.vs;
    for(const o of structures){
      if(o===st||o.anchorBase)continue;
      if(Math.abs(o.origin.y-top)>Math.max(st.vs,o.vs)*0.75)continue;
      if(o.origin.x+o.nx*o.vs<=st.origin.x||o.origin.x>=st.origin.x+st.nx*st.vs||
         o.origin.z+o.nz*o.vs<=st.origin.z||o.origin.z>=st.origin.z+st.nz*st.vs)continue;
      list.push(o);
    }
    st.supported=list;st.supportedVersion=structures.length;
    return list;
  }
  function structureWeight(st,depth){
    if(!st.activeN||depth>6)return 0;
    let mass=st.integrity?st.integrity.total:st.activeN*(st.avgVoxelMass||0);
    for(const o of supportedStructures(st))mass+=structureWeight(o,depth+1);
    return mass;
  }
  const supportBlocks=[];
  function applyDebrisLoads(st,I,load){
    const B=INTEGRITY_BLOCK,vs=st.vs,o=st.origin;
    for(const b of dynamicBodies){
      if(b.removed||!b.activeN||b.vel.lengthSq()>4)continue;
      if(b.maxX<st.minX||b.minX>st.maxX||b.maxZ<st.minZ||b.minZ>st.maxZ||
         b.minY>st.maxY+0.1||b.maxY<st.minY)continue;
      const W=bodyWorldPoints(b),n=b.pointCount,limit=b.minY+max(b.vs,0.15);
      supportBlocks.length=0;
      for(let k=0;k<n;k++){
        const y=W[k*3+1];if(y>limit)continue;
        const gx=floor((W[k*3]-o.x)/vs),gy=floor((y-0.03-o.y)/vs),gz=floor((W[k*3+2]-o.z)/vs);
        if(gx<0||gy<0||gz<0||gx>=st.nx||gy>=st.ny||gz>=st.nz)continue;
        if(!st.vox[(gy*st.nz+gz)*st.nx+gx])continue;
        const bi=(((gy/B)|0)*I.bnz+((gz/B)|0))*I.bnx+((gx/B)|0);
        if(supportBlocks.indexOf(bi)<0)supportBlocks.push(bi);
      }
      if(!supportBlocks.length)continue;
      const share=b.mass*GRAVITY/supportBlocks.length;
      for(const bi of supportBlocks)if(I.dist[bi]<Infinity)load[bi]+=share;
    }
  }
  /* A body coming to rest on a structure may overload a damaged floor. */
  function queueSupportingIntegrity(b,delay){
    staticBodiesOverlapping(b.minX,b.minY-0.3,b.minZ,b.maxX,b.maxY,b.maxZ,supportScratch);
    for(const st of supportScratch)if(st.integrity)queueIntegrity(st,delay);
  }
  const supportScratch=[];
  function redesignSupports(st,depth){
    if(depth>6)return;
    for(const below of structures){
      if(below===st)continue;
      if(supportedStructures(below).indexOf(st)<0)continue;
      if(below.integrity)designIntegrity(below);
      redesignSupports(below,depth+1);
    }
  }
  function applySupportedLoads(st,I,load){
    const above=supportedStructures(st);
    if(!above.length)return;
    const B=INTEGRITY_BLOCK,vs=st.vs,layerB=I.bnx*I.bnz,topLayer=(I.bny-1)*layerB;
    for(const o of above){
      const weight=structureWeight(o,0)*GRAVITY;
      if(weight<=0)continue;
      const x0=Math.max(0,Math.floor((o.origin.x-st.origin.x)/(vs*B)));
      const x1=Math.min(I.bnx-1,Math.floor((o.origin.x+o.nx*o.vs-st.origin.x)/(vs*B)));
      const z0=Math.max(0,Math.floor((o.origin.z-st.origin.z)/(vs*B)));
      const z1=Math.min(I.bnz-1,Math.floor((o.origin.z+o.nz*o.vs-st.origin.z)/(vs*B)));
      let count=0;
      for(let z=z0;z<=z1;z++)for(let x=x0;x<=x1;x++){
        const b=topLayer+z*I.bnx+x;if(I.mass[b]>0&&I.dist[b]<Infinity)count++;
      }
      if(!count)continue;
      const share=weight/count;
      for(let z=z0;z<=z1;z++)for(let x=x0;x<=x1;x++){
        const b=topLayer+z*I.bnx+x;if(I.mass[b]>0&&I.dist[b]<Infinity)load[b]+=share;
      }
    }
  }
  /* Remove the child block's voxels bonded across the failed interface. */
  function crumbleBond(st,child,parent,axis,dir){
    const I=st.integrity,B=INTEGRITY_BLOCK,bnx=I.bnx,bnz=I.bnz;
    const bx=child%bnx,bz=((child/bnx)|0)%bnz,by=(child/(bnx*bnz))|0;
    const x0=bx*B,y0=by*B,z0=bz*B;
    const x1=min(st.nx,x0+B),y1=min(st.ny,y0+B),z1=min(st.nz,z0+B);
    let removed=0;
    const vox=st.vox,nx=st.nx,nz=st.nz,layer=st.layer;
    for(let y=y0;y<y1;y++)for(let z=z0;z<z1;z++)for(let x=x0;x<x1;x++){
      const onFace=axis===0?(dir>0?x===x1-1:x===x0):axis===1?(dir>0?y===y1-1:y===y0):(dir>0?z===z1-1:z===z0);
      if(!onFace)continue;
      const i=(y*nz+z)*nx+x;if(!vox[i])continue;
      const j=axis===0?i+dir:axis===1?i+dir*layer:i+dir*nx;
      if(j<0||j>=st.count||!vox[j])continue;
      voxelWorldCenter(st,i,tmpA);tmpB.set((rand()-0.5)*1.2,-0.6-rand(),(rand()-0.5)*1.2);
      spawnVoxelDebris(st,i,tmpA,tmpB,0.85,2);
      if(rand()<0.35)emitDust(tmpA.x,tmpA.y,tmpA.z,0.9+rand()*0.8,dustColorFor(st,i),0.5);
      removeVoxel(st,i);removed++;destroyedPending++;
    }
    return removed;
  }
  function processIntegrity(dt){
    if(!integrityQueue.size)return;
    let budget=2;
    for(const st of Array.from(integrityQueue)){
      const I=st.integrity;
      if(!I||!st.activeN||st.removed){integrityQueue.delete(st);if(I)I.queued=false;continue;}
      I.timer-=dt;
      if(I.timer>0||budget<=0)continue;
      budget--;
      integrityQueue.delete(st);I.queued=false;
      const broken=solveIntegrity(st);
      if(broken){processEdits(null);queueIntegrity(st,0.18+rand()*0.1);}
    }
  }

  /* ---------------------------------------------------------------------
     Debris particles: small tumbling cubes with cheap world collision. They
     are the voxels a tool pulverises; real broken sections are bodies. */
  const debrisGeometry=new THREE.BoxGeometry(1,1,1);
  const debrisMaterial=new THREE.MeshLambertMaterial({color:0xffffff});
  const debrisMesh=new THREE.InstancedMesh(debrisGeometry,debrisMaterial,MAX_DEBRIS);
  debrisMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  debrisMesh.castShadow=true;debrisMesh.receiveShadow=false;debrisMesh.frustumCulled=false;
  /* r128 sizes instanceColor from the current count: create it at capacity. */
  debrisMesh.raycast=noop;
  debrisMesh.setColorAt(0,tmpColor.setRGB(1,1,1));
  debrisMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  debrisMesh.count=0;
  scene.add(debrisMesh);
  const dpx=new Float32Array(MAX_DEBRIS),dpy=new Float32Array(MAX_DEBRIS),dpz=new Float32Array(MAX_DEBRIS);
  const dvx=new Float32Array(MAX_DEBRIS),dvy=new Float32Array(MAX_DEBRIS),dvz=new Float32Array(MAX_DEBRIS);
  const drx=new Float32Array(MAX_DEBRIS),dry=new Float32Array(MAX_DEBRIS),drz=new Float32Array(MAX_DEBRIS);
  const dwx=new Float32Array(MAX_DEBRIS),dwy=new Float32Array(MAX_DEBRIS),dwz=new Float32Array(MAX_DEBRIS);
  const dsize=new Float32Array(MAX_DEBRIS),dlife=new Float32Array(MAX_DEBRIS),dage=new Float32Array(MAX_DEBRIS);
  const dstate=new Uint8Array(MAX_DEBRIS),dbounce=new Uint8Array(MAX_DEBRIS),dfresh=new Uint8Array(MAX_DEBRIS);
  let debrisCount=0,debrisCursor=0,debrisDirty=true;
  let firstColor=MAX_DEBRIS,lastColor=-1;
  let restingChips=0,debrisStepped=false;
  function allocDebris(){
    if(debrisCount<MAX_DEBRIS)return debrisCount++;
    // During a large blast the entire pool can be airborne. Avoid a
    // fruitless 4,500-slot search for every new chip in that case.
    if(restingChips)for(let n=0;n<MAX_DEBRIS;n++){
      debrisCursor=(debrisCursor+1)%MAX_DEBRIS;
      if(dstate[debrisCursor]===2){restingChips--;return debrisCursor;}
    }
    debrisCursor=(debrisCursor+1)%MAX_DEBRIS;
    return debrisCursor;
  }
  function spawnDebrisParticle(x,y,z,vx,vy,vz,size,r,g,b,life){
    const k=allocDebris();
    dpx[k]=x;dpy[k]=y;dpz[k]=z;dvx[k]=vx;dvy[k]=vy;dvz[k]=vz;
    drx[k]=rand()*6.28;dry[k]=rand()*6.28;drz[k]=rand()*6.28;
    dwx[k]=(rand()-0.5)*14;dwy[k]=(rand()-0.5)*14;dwz[k]=(rand()-0.5)*14;
    dsize[k]=size;dlife[k]=life||(6+rand()*7);dage[k]=0;dstate[k]=1;dbounce[k]=0;dfresh[k]=1;
    debrisMesh.setColorAt(k,tmpColor.setRGB(r,g,b));
    firstColor=min(firstColor,k);lastColor=max(lastColor,k);
    debrisDirty=true;
    return k;
  }
  /* Spawn chips for one removed voxel at a world point with a velocity. */
  function spawnVoxelDebris(b,i,p,v,scale,maxPieces){
    const pal=b.vox[i];if(!pal)return;
    const kind=palKind[pal];
    const shade=b.tint?TINT_SHADE[b.tint[i]]:1;
    const r=palR[pal]/255*shade,g=palG[pal]/255*shade,bl=palB[pal]/255*shade;
    const vs=b.vs;
    const pieces=Math.max(1,Math.min(maxPieces||1,kind===KIND.GLASS?3:2));
    for(let n=0;n<pieces;n++){
      const size=vs*(kind===KIND.GLASS?0.28:0.42)*(0.55+rand()*0.6)*(scale||1);
      spawnDebrisParticle(p.x+(rand()-0.5)*vs*0.6,p.y+(rand()-0.5)*vs*0.6,p.z+(rand()-0.5)*vs*0.6,
        v.x+(rand()-0.5)*1.6,v.y+(rand()-0.5)*1.6,v.z+(rand()-0.5)*1.6,Math.max(0.025,size),r,g,bl);
    }
  }
  function wakeDebrisRegion(minX,minY,minZ,maxX,maxY,maxZ){
    if(!restingChips)return;
    for(let k=0;k<debrisCount;k++){
      if(dstate[k]!==2)continue;
      if(dpx[k]<minX||dpx[k]>maxX||dpy[k]<minY||dpy[k]>maxY||dpz[k]<minZ||dpz[k]>maxZ)continue;
      dstate[k]=1;restingChips--;
    }
  }
  function debrisInSolid(x,y,z){
    if(y<groundY)return true;
    return staticSolidAt(x,y,z,null);
  }
  function stepDebris(dt){
    debrisStepped=true;
    const drag=exp(-0.25*dt);
    let active=0;
    for(let k=0;k<debrisCount;k++){
      const s=dstate[k];if(!s)continue;
      dage[k]+=dt;
      if(dage[k]>dlife[k]){
        const fade=dage[k]-dlife[k];
        if(fade>1.2){if(s===2)restingChips--;dstate[k]=0;debrisDirty=true;continue;}
        debrisDirty=true;
        if(s===2)continue;
      }
      if(s===2)continue;
      active++;
      dvy[k]-=GRAVITY*dt;
      dvx[k]*=drag;dvz[k]*=drag;
      const x0=dpx[k],y0=dpy[k],z0=dpz[k];
      let x1=x0+dvx[k]*dt,y1=y0+dvy[k]*dt,z1=z0+dvz[k]*dt;
      const half=dsize[k]*0.5;
      let supported=false;
      /* Fast chips sweep their path so a thin wall cannot be skipped. */
      const travel2=(x1-x0)*(x1-x0)+(y1-y0)*(y1-y0)+(z1-z0)*(z1-z0);
      if(travel2>0.0144&&staticSegmentHit(x0,y0,z0,x1,y1,z1)){
        const t=max(0,segmentHit.t-0.002/sqrt(travel2));
        x1=x0+(x1-x0)*t;y1=y0+(y1-y0)*t;z1=z0+(z1-z0)*t;
        const nx=segmentHit.nx,ny=segmentHit.ny,nz=segmentHit.nz;
        const vn=dvx[k]*nx+dvy[k]*ny+dvz[k]*nz;
        if(vn<0){
          dvx[k]-=nx*vn*1.3;dvy[k]-=ny*vn*1.3;dvz[k]-=nz*vn*1.3;
          dvx[k]*=0.6;dvy[k]*=ny>0?0.6:1;dvz[k]*=0.6;
        }
        x1+=nx*0.003;y1+=ny*0.003;z1+=nz*0.003;
        if(ny>0.5)supported=true;
      }
      if(y1-half<groundY){
        y1=groundY+half;
        if(dvy[k]<0){dvy[k]=-dvy[k]*0.28;dvx[k]*=0.62;dvz[k]*=0.62;dwx[k]*=0.5;dwy[k]*=0.5;dwz[k]*=0.5;}
        supported=true;
      }else if(debrisInSolid(x1,y1-half,z1)){
        /* Resolve per axis against the cell we came from. */
        if(!debrisInSolid(x1,y0-half,z1)){
          y1=y0;if(dvy[k]<0){dvy[k]=-dvy[k]*0.25;dvx[k]*=0.6;dvz[k]*=0.6;supported=true;}
          else dvy[k]=-dvy[k]*0.25;
        }else if(!debrisInSolid(x0,y1-half,z1)){x1=x0;dvx[k]=-dvx[k]*0.3;}
        else if(!debrisInSolid(x1,y1-half,z0)){z1=z0;dvz[k]=-dvz[k]*0.3;}
        else{x1=x0;y1=y0;z1=z0;dvx[k]*=-0.3;dvy[k]=abs(dvy[k])*0.2;dvz[k]*=-0.3;supported=true;}
        dwx[k]*=0.6;dwy[k]*=0.6;dwz[k]*=0.6;
      }
      dpx[k]=x1;dpy[k]=y1;dpz[k]=z1;
      drx[k]+=dwx[k]*dt;dry[k]+=dwy[k]*dt;drz[k]+=dwz[k]*dt;
      if(supported&&dvx[k]*dvx[k]+dvy[k]*dvy[k]+dvz[k]*dvz[k]<0.18){
        dvx[k]=dvy[k]=dvz[k]=0;dwx[k]=dwy[k]=dwz[k]=0;
        /* Lie flat-ish: snap to the nearest quarter turn about each axis. */
        drx[k]=Math.round(drx[k]/1.5708)*1.5708;drz[k]=Math.round(drz[k]/1.5708)*1.5708;
        dstate[k]=2;restingChips++;dfresh[k]=1;
      }
    }
    if(active)debrisDirty=true;
  }
  function composeDebrisMatrix(k,M,o){
    let size=dsize[k];
    if(dage[k]>dlife[k])size*=max(0,1-(dage[k]-dlife[k])/1.2);
    size=max(0.0001,size);
    const a=cos(drx[k]),b=sin(drx[k]),c=cos(dry[k]),d=sin(dry[k]),
      e=cos(drz[k]),f=sin(drz[k]);
    const ae=a*e,af=a*f,be=b*e,bf=b*f;
    M[o]=c*e*size;M[o+1]=(af+be*d)*size;M[o+2]=(bf-ae*d)*size;M[o+3]=0;
    M[o+4]=-c*f*size;M[o+5]=(ae-bf*d)*size;M[o+6]=(be+af*d)*size;M[o+7]=0;
    M[o+8]=d*size;M[o+9]=-b*c*size;M[o+10]=a*c*size;M[o+11]=0;
    M[o+12]=dpx[k];M[o+13]=dpy[k];M[o+14]=dpz[k];M[o+15]=1;
  }
  /* Live particles are packed to the front of the instance buffer. Moving,
     fading and freshly spawned chips recompose their matrix; resting chips
     only copy theirs when compaction moves them. */
  function refreshDebrisInstances(){
    if(!debrisDirty)return;
    debrisDirty=false;
    const stepped=debrisStepped;debrisStepped=false;
    const M=debrisMesh.instanceMatrix.array;
    const C=debrisMesh.instanceColor?debrisMesh.instanceColor.array:null;
    let n=0,first=MAX_DEBRIS,last=-1;
    for(let k=0;k<debrisCount;k++){
      const s=dstate[k];if(!s)continue;
      if(n!==k){
        moveDebrisSlot(k,n);
        M.copyWithin(n*16,k*16,k*16+16);
        first=min(first,n);last=n;
        if(C){
          C.copyWithin(n*3,k*3,k*3+3);
          firstColor=min(firstColor,n);lastColor=max(lastColor,n);
        }
      }
      // Between rigid steps a shot can add chips without moving any of
      // the other 4,499. Only their new slots need trigonometry.
      if(dfresh[n]||(stepped&&(s===1||dage[n]>dlife[n]))){
        composeDebrisMatrix(n,M,n*16);dfresh[n]=0;
        first=min(first,n);last=n;
      }
      n++;
    }
    debrisCount=n;
    debrisMesh.count=n;
    uploadInstances(debrisMesh.instanceMatrix,first,last);
    uploadInstances(debrisMesh.instanceColor,firstColor,min(n-1,lastColor));
    firstColor=MAX_DEBRIS;lastColor=-1;
  }
  function uploadInstances(attribute,first,last){
    if(last<first)return;
    // Multiple ticks can precede a draw. Keep their union until Three
    // resets the range on upload, including slots moved by compaction.
    const range=attribute.updateRange,size=attribute.itemSize;
    let start=first*size,end=(last+1)*size;
    if(range.count>0){
      start=min(start,range.offset);end=max(end,range.offset+range.count);
    }
    range.offset=start;range.count=end-start;
    attribute.needsUpdate=true;
  }
  function moveDebrisSlot(from,to){
    dpx[to]=dpx[from];dpy[to]=dpy[from];dpz[to]=dpz[from];
    dvx[to]=dvx[from];dvy[to]=dvy[from];dvz[to]=dvz[from];
    drx[to]=drx[from];dry[to]=dry[from];drz[to]=drz[from];
    dwx[to]=dwx[from];dwy[to]=dwy[from];dwz[to]=dwz[from];
    dsize[to]=dsize[from];dlife[to]=dlife[from];dage[to]=dage[from];
    dstate[to]=dstate[from];dbounce[to]=dbounce[from];dfresh[to]=dfresh[from];
    dstate[from]=0;
  }

  /* ---------------------------------------------------------------------
     Sprites: soft camera-facing quads for smoke and dust (alpha blended)
     and flames and sparks (additive). One instanced draw per blend mode. */
  const spriteVertex=`
attribute vec4 spritePose;
attribute float spriteAngle;
attribute vec4 spriteColor;
varying vec4 vSpriteColor;
varying vec2 vSpriteUv;
void main(){
  vec3 center=spritePose.xyz;
  float size=spritePose.w;
  float angle=spriteAngle;
  vec4 mv=modelViewMatrix*vec4(center,1.0);
  float c=cos(angle),s=sin(angle);
  vec2 corner=vec2(position.x*c-position.y*s,position.x*s+position.y*c);
  mv.xy+=corner*size;
  gl_Position=projectionMatrix*mv;
  vSpriteColor=spriteColor;
  vSpriteUv=uv;
}`;
  const spriteFragment=`
uniform float shadeTop;
varying vec4 vSpriteColor;
varying vec2 vSpriteUv;
void main(){
  vec2 p=vSpriteUv-0.5;
  float d=length(p)*2.0;
  float a=smoothstep(1.0,0.15,d)*vSpriteColor.a;
  if(a<0.004)discard;
  /* Cheap volume lighting: puffs read lit from above and denser inside. */
  float lit=mix(1.0,0.72+0.5*vSpriteUv.y-0.18*(1.0-d),shadeTop);
  gl_FragColor=vec4(vSpriteColor.rgb*lit,a);
}`;
  function createSpritePool(max,additive){
    // A billboard has five pose values. Stream those and RGBA in one
    // buffer, without the eleven constant entries of an instance matrix.
    const geometry=new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(1,1));
    const stream=new THREE.InstancedInterleavedBuffer(new Float32Array(max*9),9);
    stream.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('spritePose',new THREE.InterleavedBufferAttribute(stream,4,0));
    geometry.setAttribute('spriteAngle',new THREE.InterleavedBufferAttribute(stream,1,4));
    geometry.setAttribute('spriteColor',new THREE.InterleavedBufferAttribute(stream,4,5));
    const material=new THREE.ShaderMaterial({vertexShader:spriteVertex,fragmentShader:spriteFragment,
      uniforms:{shadeTop:{value:additive?0:1}},
      transparent:true,depthWrite:false,blending:additive?THREE.AdditiveBlending:THREE.NormalBlending});
    const mesh=new THREE.Mesh(geometry,material);
    mesh.frustumCulled=false;mesh.raycast=noop;geometry.instanceCount=0;mesh.renderOrder=3;
    scene.add(mesh);
    return {max,mesh,stream,count:0,dirty:false,dragDt:0,decay:new Float64Array(max),
      px:new Float32Array(max),py:new Float32Array(max),pz:new Float32Array(max),
      vx:new Float32Array(max),vy:new Float32Array(max),vz:new Float32Array(max),
      size:new Float32Array(max),grow:new Float32Array(max),life:new Float32Array(max),
      age:new Float32Array(max),r:new Float32Array(max),g:new Float32Array(max),b:new Float32Array(max),
      alpha:new Float32Array(max),drag:new Float32Array(max),lift:new Float32Array(max),
      angle:new Float32Array(max),spin:new Float32Array(max),cursor:0};
  }
  const smokePool=createSpritePool(MAX_SMOKE,false);
  const glowPool=createSpritePool(MAX_GLOW,true);
  function emitSprite(pool,x,y,z,vx,vy,vz,size,grow,life,r,g,b,alpha,drag,lift){
    let k;
    if(pool.count<pool.max)k=pool.count++;
    else{pool.cursor=(pool.cursor+1)%pool.max;k=pool.cursor;}
    pool.px[k]=x;pool.py[k]=y;pool.pz[k]=z;pool.vx[k]=vx;pool.vy[k]=vy;pool.vz[k]=vz;
    pool.size[k]=size;pool.grow[k]=grow;pool.life[k]=life;pool.age[k]=0;
    pool.r[k]=r;pool.g[k]=g;pool.b[k]=b;pool.alpha[k]=alpha;pool.drag[k]=drag;pool.lift[k]=lift;
    // Cache from the stored Float32 coefficient, just as stepSprites
    // would read it. A recycled slot can have a different material.
    pool.decay[k]=exp(-pool.drag[k]*pool.dragDt);
    pool.dirty=true;
    pool.angle[k]=rand()*6.283;pool.spin[k]=(rand()-0.5)*1.2;
    return k;
  }
  function emitDust(x,y,z,size,color,alpha){
    const c=color||dustDefault;
    emitSprite(smokePool,x,y,z,(rand()-0.5)*1.4,0.25+rand()*0.6,(rand()-0.5)*1.4,
      size*(0.6+rand()*0.5),size*0.9,1.6+rand()*1.6,c.r,c.g,c.b,alpha===undefined?0.55:alpha,1.4,0.15);
  }
  function emitSmoke(x,y,z,size,dark,alpha){
    const v=dark?0.12+rand()*0.08:0.42+rand()*0.12;
    emitSprite(smokePool,x,y,z,(rand()-0.5)*0.6,0.9+rand()*0.9,(rand()-0.5)*0.6,
      size*(0.7+rand()*0.5),size*0.75,2.6+rand()*2.2,v,v*0.97,v*0.94,alpha===undefined?0.5:alpha,0.6,0.55);
  }
  function emitFlame(x,y,z,size){
    const hot=rand();
    emitSprite(glowPool,x,y,z,(rand()-0.5)*0.4,1.1+rand()*1.3,(rand()-0.5)*0.4,
      size*(0.6+rand()*0.6),-size*0.6,0.35+rand()*0.35,1,0.45+hot*0.35,0.1+hot*0.12,0.85,1.2,1.6);
  }
  function emitSpark(x,y,z,vx,vy,vz){
    emitSprite(glowPool,x,y,z,vx,vy,vz,0.07+rand()*0.06,-0.05,0.25+rand()*0.35,1,0.8,0.42,1,0.4,-GRAVITY*0.35);
  }
  const dustDefault={r:0.55,g:0.52,b:0.47};
  const dustScratch={r:0,g:0,b:0};
  function dustColorFor(b,i){
    const p=b.vox[i]||1;
    dustScratch.r=0.35+palR[p]/255*0.45;dustScratch.g=0.33+palG[p]/255*0.45;dustScratch.b=0.31+palB[p]/255*0.45;
    return dustScratch;
  }
  function stepSprites(pool,dt){
    if(!pool.count)return;
    if(pool.dragDt!==dt){
      pool.dragDt=dt;
      for(let k=0;k<pool.count;k++)pool.decay[k]=exp(-pool.drag[k]*dt);
    }
    pool.dirty=true;
    for(let k=0;k<pool.count;k++){
      if(pool.age[k]>=pool.life[k])continue;
      pool.age[k]+=dt;
      const drag=pool.decay[k];
      pool.vx[k]*=drag;pool.vy[k]=pool.vy[k]*drag+pool.lift[k]*dt;pool.vz[k]*=drag;
      pool.px[k]+=pool.vx[k]*dt;pool.py[k]+=pool.vy[k]*dt;pool.pz[k]+=pool.vz[k]*dt;
      pool.size[k]=max(0.01,pool.size[k]+pool.grow[k]*dt);
      pool.angle[k]+=pool.spin[k]*dt;
    }
  }
  function refreshSprites(pool){
    // Presentation can run several times between simulation ticks.
    if(!pool.dirty)return;
    pool.dirty=false;
    const m=pool.stream.array;
    let n=0;
    for(let k=0;k<pool.count;k++){
      const age=pool.age[k],life=pool.life[k];
      if(age>=life)continue;
      const t=age/life;
      /* Fade in quickly, out slowly. */
      const fade=min(1,t*8)*(1-t)*(1-t*0.35);
      const o=n*9;
      m[o]=pool.px[k];m[o+1]=pool.py[k];m[o+2]=pool.pz[k];
      m[o+3]=pool.size[k];m[o+4]=pool.angle[k];
      m[o+5]=pool.r[k];m[o+6]=pool.g[k];m[o+7]=pool.b[k];m[o+8]=pool.alpha[k]*fade;
      n++;
    }
    pool.mesh.geometry.instanceCount=n;
    if(n){
      pool.stream.updateRange.count=n*9;
      pool.stream.needsUpdate=true;
    }else pool.count=0;
    /* Compact dead sprites occasionally so the scan stays short. */
    if(pool.count>64&&n<pool.count*0.5)compactSprites(pool);
  }
  function compactSprites(pool){
    let n=0;
    const keys=['px','py','pz','vx','vy','vz','size','grow','life','age','r','g','b','alpha','drag','decay','lift','angle','spin'];
    for(let k=0;k<pool.count;k++){
      if(pool.age[k]>=pool.life[k])continue;
      if(n!==k)for(const key of keys)pool[key][n]=pool[key][k];
      n++;
    }
    pool.count=n;pool.cursor=n?pool.cursor%n:0;
  }

  /* ---------------------------------------------------------------------
     Dynamic light. A fixed pool of point lights (fixed so shaders never
     recompile) serves explosion flashes first, then the largest fire
     clusters nearest the camera, with flicker. */
  const viewCamera=options.camera||null;
  const LIGHT_COUNT=options.dynamicLights===undefined?4:Math.max(0,options.dynamicLights|0);
  const lightPool=[];
  for(let i=0;i<LIGHT_COUNT;i++){
    const light=new THREE.PointLight(0xffa04a,0,14,2);
    light.castShadow=false;scene.add(light);
    lightPool.push({light,life:0,max:1,peak:0,fire:null,phase:i*1.7});
  }
  let lightClock=0,fireLightTimer=0;
  function flashLight(x,y,z,color,intensity,distance,life){
    let best=null,score=Infinity;
    for(const e of lightPool){
      const s=e.life>0?e.peak*e.life/e.max:(e.fire?-0.5:-1);
      if(s<score){score=s;best=e;}
    }
    if(!best)return;
    best.light.position.set(x,y,z);best.light.color.set(color);best.light.distance=distance;
    best.peak=intensity;best.life=life;best.max=life;best.fire=null;
  }
  const fireClusters=new Map();
  function assignFireLights(){
    fireClusters.clear();
    for(const f of fires){
      const b=f.body;if(b.removed||!b.vox[f.index])continue;
      voxelWorldCenter(b,f.index,tmpA);
      const key=Math.floor(tmpA.x/3)*73856093^Math.floor(tmpA.y/3)*19349663^Math.floor(tmpA.z/3)*83492791;
      let c=fireClusters.get(key);
      if(!c){c={x:0,y:0,z:0,n:0,score:0};fireClusters.set(key,c);}
      c.x+=tmpA.x;c.y+=tmpA.y;c.z+=tmpA.z;c.n++;
    }
    const list=[];
    for(const c of fireClusters.values()){
      c.x/=c.n;c.y/=c.n;c.z/=c.n;
      const d2=viewCamera?viewCamera.position.distanceToSquared(tmpB.set(c.x,c.y,c.z)):0;
      c.score=c.n/(1+d2/400);list.push(c);
    }
    list.sort((a,c)=>c.score-a.score);
    let k=0;
    for(const e of lightPool){
      if(e.life>0)continue;
      e.fire=list[k++]||null;
      if(e.fire){e.light.position.set(e.fire.x,e.fire.y+0.6,e.fire.z);e.light.color.set(0xff8a3a);e.light.distance=9;}
    }
  }
  function stepLights(dt){
    lightClock+=dt;fireLightTimer-=dt;
    if(fireLightTimer<=0){fireLightTimer=0.25;assignFireLights();}
    for(const e of lightPool){
      if(e.life>0){
        e.life-=dt;const t=Math.max(0,e.life/e.max);
        e.light.intensity=e.peak*t*t;
        if(e.life<=0)e.light.intensity=0;
        continue;
      }
      if(e.fire){
        const flicker=0.7+0.18*Math.sin(lightClock*23+e.phase)+0.12*Math.sin(lightClock*7.3+e.phase*2);
        e.light.intensity=Math.min(2.6,0.55+e.fire.n*0.12)*flicker;
      }else e.light.intensity=0;
    }
  }

  /* Ground scorch: pixel-noise splats where blasts touched the ground. */
  const MAX_SCORCH=96;
  const scorchGeometry=new THREE.PlaneGeometry(1,1);scorchGeometry.rotateX(-Math.PI/2);
  const scorchAlpha=new THREE.InstancedBufferAttribute(new Float32Array(MAX_SCORCH),1);
  scorchAlpha.setUsage(THREE.DynamicDrawUsage);
  scorchGeometry.setAttribute('scorchAlpha',scorchAlpha);
  const scorchMaterial=new THREE.ShaderMaterial({
    vertexShader:`attribute float scorchAlpha;varying float vAlpha;varying vec2 vUv;
void main(){vUv=uv;vAlpha=scorchAlpha;gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.0);}`,
    fragmentShader:`varying float vAlpha;varying vec2 vUv;
float h(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}
void main(){
  vec2 cell=floor(vUv*22.0);
  float d=length((cell+0.5)/22.0-0.5)*2.0;
  float a=smoothstep(1.0,0.25,d+(h(cell)-0.5)*0.45)*vAlpha;
  if(a<0.01)discard;
  gl_FragColor=vec4(0.05,0.045,0.04,a*0.82);
}`,
    transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-2,polygonOffsetUnits:-2});
  const scorchMesh=new THREE.InstancedMesh(scorchGeometry,scorchMaterial,MAX_SCORCH);
  scorchMesh.frustumCulled=false;scorchMesh.raycast=noop;scorchMesh.count=0;scorchMesh.renderOrder=1;
  scene.add(scorchMesh);
  const scorchAge=new Float32Array(MAX_SCORCH);
  let scorchCount=0,scorchCursor=0;
  const scorchDummy=new THREE.Object3D();
  function addScorch(x,z,size){
    const k=scorchCount<MAX_SCORCH?scorchCount++:(scorchCursor=(scorchCursor+1)%MAX_SCORCH);
    scorchDummy.position.set(x,groundY+0.012+k*0.0001,z);
    scorchDummy.rotation.set(0,rand()*6.283,0);scorchDummy.scale.set(size,1,size);
    scorchDummy.updateMatrix();scorchMesh.setMatrixAt(k,scorchDummy.matrix);
    scorchAge[k]=0;scorchAlpha.array[k]=1;scorchMesh.count=scorchCount;
    scorchMesh.instanceMatrix.needsUpdate=true;scorchAlpha.needsUpdate=true;
  }
  function stepScorch(dt){
    let dirty=false;
    for(let k=0;k<scorchCount;k++){
      scorchAge[k]+=dt;
      if(scorchAge[k]>90){const a=Math.max(0,1-(scorchAge[k]-90)/30);if(a!==scorchAlpha.array[k]){scorchAlpha.array[k]=a;dirty=true;}}
    }
    if(dirty)scorchAlpha.needsUpdate=true;
  }

  /* ---------------------------------------------------------------------
     Fire. Flammable voxels ignite from explosions and incendiary rounds,
     char as they burn, spread to flammable neighbours and finally burn away,
     which feeds back into connectivity and structural failure. */
  const fires=[];
  const fireKeys=new Set();
  let fireAccumulator=0;
  function fireKey(b,i){return b.id*16777216+i;}
  function igniteVoxel(b,i,strength){
    if(fires.length>=MAX_FIRES||b.removed)return false;
    const p=b.vox[i];if(!p)return false;
    const flammable=b.explosive?0.6:kindFlammable[palKind[p]];
    if(!flammable)return false;
    const key=fireKey(b,i);
    if(fireKeys.has(key))return false;
    fireKeys.add(key);
    if(b.explosive&&!b.explosive.triggered)armExplosive(b,2.2+rand()*2.5);
    fires.push({body:b,index:i,key,age:0,burn:(3.2+rand()*3.8)/Math.max(0.35,flammable),
      spread:0.4+rand()*0.6,emit:rand()*0.2,stage:0,strength:strength||1});
    b.fireCount++;
    return true;
  }
  function ignite(point,radius,chance){
    const r=radius||0.6;
    let lit=0;
    forBodiesNear(point,r+0.5,b=>{
      forVoxelsInSphere(b,point,r,(i,d)=>{
        if(rand()<(chance===undefined?0.6:chance)*(1-d/r*0.5)&&igniteVoxel(b,i))lit++;
      });
    });
    return lit;
  }
  function fireSurfacePoint(b,i,out){
    voxelWorldCenter(b,i,out);
    out.y+=b.vs*0.45;
    return out;
  }
  function stepFires(dt){
    fireAccumulator+=dt;
    /* Visual emission every step, simulation at 10 Hz. */
    for(let n=0;n<fires.length;n++){
      const f=fires[n],b=f.body;
      if(b.removed||!b.vox[f.index])continue;
      f.emit-=dt;
      if(f.emit<=0){
        f.emit=0.09+rand()*0.12;
        fireSurfacePoint(b,f.index,tmpA);
        const s=b.vs*(1.5+Math.min(1,f.age*0.6));
        emitFlame(tmpA.x+(rand()-0.5)*b.vs,tmpA.y,tmpA.z+(rand()-0.5)*b.vs,s);
        if(rand()<0.3)emitSmoke(tmpA.x,tmpA.y+b.vs,tmpA.z,s*1.6,true,0.42);
        if(rand()<0.08)emitSpark(tmpA.x,tmpA.y,tmpA.z,(rand()-0.5)*1.5,1.5+rand()*2,(rand()-0.5)*1.5);
      }
    }
    if(fireAccumulator<0.1)return;
    const step=fireAccumulator;fireAccumulator=0;
    for(let n=fires.length-1;n>=0;n--){
      const f=fires[n],b=f.body;
      if(b.removed||!b.vox[f.index]){dropFire(n);continue;}
      f.age+=step;
      const progress=f.age/f.burn;
      const stage=progress>0.75?3:(progress>0.45?2:(progress>0.15?1:0));
      if(stage>f.stage){f.stage=stage;setVoxelTint(b,f.index,stage===1?90:(stage===2?170:235));}
      f.spread-=step;
      if(f.spread<=0){
        f.spread=0.55+rand()*0.75;
        spreadFire(f);
      }
      if(f.age>=f.burn){
        voxelWorldCenter(b,f.index,tmpA);
        tmpB.set((rand()-0.5)*0.4,-0.2,(rand()-0.5)*0.4);
        spawnDebrisParticle(tmpA.x,tmpA.y,tmpA.z,tmpB.x,tmpB.y,tmpB.z,b.vs*0.3,0.08,0.07,0.06,4+rand()*4);
        emitSmoke(tmpA.x,tmpA.y,tmpA.z,b.vs*3,true,0.5);
        removeVoxel(b,f.index);destroyedPending++;
        dropFire(n);
      }
    }
    processEdits(null);
  }
  function dropFire(n){
    const f=fires[n];
    fireKeys.delete(f.key);
    if(f.body)f.body.fireCount=Math.max(0,f.body.fireCount-1);
    fires[n]=fires[fires.length-1];fires.pop();
  }
  function spreadFire(f){
    const b=f.body,nx=b.nx,nz=b.nz,layer=b.layer;
    const i=f.index,x=i%nx,z=((i/nx)|0)%nz,y=(i/layer)|0;
    for(let attempt=0;attempt<3;attempt++){
      /* Flames climb: bias candidates upward. */
      const dx=Math.floor(rand()*3)-1,dz=Math.floor(rand()*3)-1;
      const dy=rand()<0.55?1:(rand()<0.5?0:-1);
      const cx=x+dx,cy=y+dy,cz=z+dz;
      if(cx<0||cy<0||cz<0||cx>=nx||cy>=b.ny||cz>=nz)continue;
      const j=(cy*nz+cz)*nx+cx;
      const p=b.vox[j];if(!p)continue;
      if(rand()<kindFlammable[palKind[p]]*0.8)igniteVoxel(b,j);
    }
    /* Neighbouring bodies (a wooden crate against a burning wall). */
    if(rand()<0.15){
      fireSurfacePoint(b,i,tmpC);
      tmpC.x+=(rand()-0.5)*b.vs*3;tmpC.y+=(rand()-0.2)*b.vs*2;tmpC.z+=(rand()-0.5)*b.vs*3;
      forBodiesNear(tmpC,0.05,o=>{
        if(o===b)return;
        const j=bodyVoxelAtWorld(o,tmpC.x,tmpC.y,tmpC.z);
        if(j>=0)igniteVoxel(o,j);
      });
    }
  }
  function bodyVoxelAtWorld(b,x,y,z){
    let lx,ly,lz;
    if(b.isStatic){lx=x-b.origin.x;ly=y-b.origin.y;lz=z-b.origin.z;}
    else{bodyLocalPoint(b,x,y,z,tmpD);lx=tmpD.x;ly=tmpD.y;lz=tmpD.z;}
    const gx=Math.floor(lx/b.vs),gy=Math.floor(ly/b.vs),gz=Math.floor(lz/b.vs);
    if(gx<0||gy<0||gz<0||gx>=b.nx||gy>=b.ny||gz>=b.nz)return -1;
    const i=(gy*b.nz+gz)*b.nx+gx;
    return b.vox[i]?i:-1;
  }

  /* ---------------------------------------------------------------------
     Spatial helpers for tools. */
  const nearStatic=[],nearBodies=[];
  function forBodiesNear(p,r,fn,only){
    if(only){if(!only.removed&&only.activeN)fn(only);return;}
    staticBodiesOverlapping(p.x-r,p.y-r,p.z-r,p.x+r,p.y+r,p.z+r,nearStatic);
    nearBodies.length=0;
    for(const st of nearStatic)nearBodies.push(st);
    for(const b of dynamicBodies){
      if(b.removed||!b.activeN)continue;
      if(p.x+r<b.minX||p.x-r>b.maxX||p.y+r<b.minY||p.y-r>b.maxY||p.z+r<b.minZ||p.z-r>b.maxZ)continue;
      nearBodies.push(b);
    }
    const list=nearBodies.slice();
    for(const b of list)if(!b.removed&&b.activeN)fn(b);
  }
  /* Visit solid voxels whose centres lie within r of a world point. */
  function forVoxelsInSphere(b,center,r,fn){
    let lx,ly,lz;
    if(b.isStatic){lx=center.x-b.origin.x;ly=center.y-b.origin.y;lz=center.z-b.origin.z;}
    else{bodyLocalPoint(b,center.x,center.y,center.z,tmpD);lx=tmpD.x;ly=tmpD.y;lz=tmpD.z;}
    const vs=b.vs;
    const x0=max(0,floor((lx-r)/vs)),x1=min(b.nx-1,floor((lx+r)/vs));
    const y0=max(0,floor((ly-r)/vs)),y1=min(b.ny-1,floor((ly+r)/vs));
    const z0=max(0,floor((lz-r)/vs)),z1=min(b.nz-1,floor((lz+r)/vs));
    if(x0>x1||y0>y1||z0>z1)return;
    const r2=r*r,vox=b.vox,nx=b.nx,nz=b.nz;
    for(let y=y0;y<=y1;y++){
      const dy=(y+0.5)*vs-ly,dy2=dy*dy;
      for(let z=z0;z<=z1;z++){
        const dz=(z+0.5)*vs-lz,dz2=dz*dz;
        if(dy2+dz2>r2)continue;
        const row=(y*nz+z)*nx;
        for(let x=x0;x<=x1;x++){
          const i=row+x;if(!vox[i])continue;
          const dx=(x+0.5)*vs-lx,d2=dx*dx+dy2+dz2;
          if(d2<=r2)fn(i,sqrt(d2));
        }
      }
    }
  }
  /* Fraction of a tool's radius that removes a material at a given power. */
  function materialReach(kind,power){
    const h=kindHardness[kind];
    const f=1-h*0.92/Math.max(0.04,power);
    return f<=0?0:Math.pow(f,0.6);
  }

  const blastCover=[];
  // If a solid box spans the whole source-to-body envelope on two axes
  // and separates them on the third, every surface ray must cross it.
  // Even a single missing voxel requires the exact per-sample test.
  function fullyShielded(b,c,cover){
    const x0=min(c.x,b.minX),y0=min(c.y,b.minY),z0=min(c.z,b.minZ);
    const x1=max(c.x,b.maxX),y1=max(c.y,b.maxY),z1=max(c.z,b.maxZ);
    staticBodiesOverlapping(x0,y0,z0,x1,y1,z1,cover);
    for(const st of cover){
      if(st.activeN!==st.count)continue;
      const spansX=x0>=st.minX&&x1<=st.maxX;
      const spansY=y0>=st.minY&&y1<=st.maxY;
      const spansZ=z0>=st.minZ&&z1<=st.maxZ;
      if(spansY&&spansZ&&((c.x<=st.minX&&b.minX>=st.maxX)||(c.x>=st.maxX&&b.maxX<=st.minX)))return true;
      if(spansX&&spansZ&&((c.y<=st.minY&&b.minY>=st.maxY)||(c.y>=st.maxY&&b.maxY<=st.minY)))return true;
      if(spansX&&spansY&&((c.z<=st.minZ&&b.minZ>=st.maxZ)||(c.z>=st.maxZ&&b.maxZ<=st.minZ)))return true;
    }
    return false;
  }
  let blastStamp=0;
  /* Pressure impulse at a body's surface points: light pieces fly, heavy
     sections lurch and spin about their exposed side. */
  function applyBlastToBody(b,ctx){
    if(b.isStatic||b.removed||!ctx||!ctx.impulse||b.blastStamp===ctx.stamp)return;
    const c=ctx.center,reach=ctx.radius*2.4;
    if(c.x+reach<b.minX||c.x-reach>b.maxX||c.y+reach<b.minY||c.y-reach>b.maxY||
       c.z+reach<b.minZ||c.z-reach>b.maxZ)return;
    b.blastStamp=ctx.stamp;
    if(fullyShielded(b,c,blastCover))return;
    if(b.pointsDirty)buildBodyPoints(b);
    const pts=b.points,n=b.pointCount;
    if(!n)return;
    const stride=max(1,floor(n/48));
    const area=b.vs*b.vs*(n/max(1,Math.ceil(n/stride)))*0.5;
    let applied=false;
    for(let k=0;k<n;k+=stride){
      const R=b.R,x=pts[k*3],y=pts[k*3+1],z=pts[k*3+2];
      const wx=b.pos.x+R[0]*x+R[1]*y+R[2]*z,wy=b.pos.y+R[3]*x+R[4]*y+R[5]*z,wz=b.pos.z+R[6]*x+R[7]*y+R[8]*z;
      let dx=wx-c.x,dy=wy-c.y,dz=wz-c.z;
      const d2=dx*dx+dy*dy+dz*dz;
      if(d2>=reach*reach)continue;
      if(blastCover.length&&traceStaticSegment(blastCover,c.x,c.y,c.z,wx,wy,wz,true))continue;
      const d=sqrt(d2);
      const falloff=1-d/reach;
      const j=ctx.impulse*2600*area*falloff*falloff;
      if(d>1e-4){dx/=d;dy/=d;dz/=d;}else{dx=0;dy=1;dz=0;}
      applyImpulseAt(b,wx,wy,wz,dx*j,(dy+0.25)*j,dz*j);
      applied=true;
    }
    if(applied){
      wakeBody(b);
      clampBodySpeed(b,34,20);
    }
  }
  function addBlastVelocity(p,v,ctx){
    let dx=p.x-ctx.center.x,dy=p.y-ctx.center.y,dz=p.z-ctx.center.z;
    const d=Math.sqrt(dx*dx+dy*dy+dz*dz)||1;
    const falloff=Math.max(0,1-d/(ctx.radius*2.2));
    const speed=(ctx.debrisSpeed||10)*falloff*(0.6+rand()*0.8);
    v.x+=dx/d*speed;v.y+=(dy/d+0.45)*speed;v.z+=dz/d*speed;
    return v;
  }
  function applyImpulseAt(b,px,py,pz,jx,jy,jz){
    if(b.isStatic||b.removed||b.invMass<=0)return;
    b.vel.x+=jx*b.invMass;b.vel.y+=jy*b.invMass;b.vel.z+=jz*b.invMass;
    const rx=px-b.pos.x,ry=py-b.pos.y,rz=pz-b.pos.z;
    const tx=ry*jz-rz*jy,ty=rz*jx-rx*jz,tz=rx*jy-ry*jx;
    const I=b.invIW;
    b.angVel.x+=I[0]*tx+I[1]*ty+I[2]*tz;
    b.angVel.y+=I[3]*tx+I[4]*ty+I[5]*tz;
    b.angVel.z+=I[6]*tx+I[7]*ty+I[8]*tz;
  }
  function clampBodySpeed(b,maxLinear,maxAngular){
    const v=b.vel.length();if(v>maxLinear)b.vel.multiplyScalar(maxLinear/v);
    const w=b.angVel.length();if(w>maxAngular)b.angVel.multiplyScalar(maxAngular/w);
  }

  /* ---------------------------------------------------------------------
     Carving. A sphere removes every voxel whose material reach covers its
     distance; edges are jittered per voxel so holes are ragged. Hard voxels
     just outside the reach take accumulated damage; explosions scorch. */
  const cutRadius=new Float64Array(kindHardness.length);
  function carveSphere(center,radius,o,deferEdits=false){
    cutRadius.fill(-1);
    o=o||{};
    const power=o.power===undefined?1:o.power;
    const ctx={center:center.clone?center.clone():new THREE.Vector3(center.x,center.y,center.z),
      radius,power,impulse:o.impulse||0,debrisSpeed:o.debrisSpeed||(4+radius*3),stamp:++blastStamp};
    let removed=0,budget=o.debrisBudget===undefined?160:o.debrisBudget;
    const scorch=!!o.scorch,chip=o.chip===undefined?0.6:o.chip;
    const dustBudget={n:o.dust===undefined?6:o.dust};
    forBodiesNear(center,radius*1.5+0.6,b=>{
      const vs=b.vs,bodyId=b.id;
      const reachMax=radius*1.45+vs;
      const victims=[];
      if(b.explosive&&!b.explosive.triggered)forVoxelsInSphere(b,center,radius,()=>{
        if(!b.explosive.triggered)armExplosive(b,0.05+rand()*0.3);
      });
      forVoxelsInSphere(b,center,reachMax,(i,d)=>{
        const p=b.vox[i],kind=palKind[p];
        const jitter=o.noise===0?1:0.78+0.44*hash01(i*31+bodyId*977);
        if(cutRadius[kind]<0)cutRadius[kind]=radius*materialReach(kind,power);
        const rk=cutRadius[kind]*jitter;
        if(d<=rk){victims.push(i,d);return;}
        if(d<=radius*jitter&&kindHardness[kind]>0){
          /* Damage accumulates on resisting voxels inside the nominal radius. */
          if(!b.dmg)b.dmg=new Uint8Array(b.count);
          const gain=255*chip*Math.pow(power/kindHardness[kind],2)*(1-d/(radius*jitter));
          const next=b.dmg[i]+gain;
          if(next>=255){victims.push(i,d);return;}
          recordDamage(b,i,next);
          if(next>120)setVoxelTint(b,i,Math.min(150,(next-100)|0));
        }
        if(scorch&&d<=radius*1.45)setVoxelTint(b,i,Math.min(235,
          (60+175*(1-(d-rk)/Math.max(0.05,radius*1.45-rk)))|0));
      });
      for(let k=0;k<victims.length;k+=2){
        const i=victims[k];
        if(!b.vox[i])continue;
        if(budget>0&&(victims.length<40||rand()<Math.min(1,90/victims.length))){
          voxelWorldCenter(b,i,tmpA);
          pointVelocity(b,tmpA,tmpB);
          addBlastVelocity(tmpA,tmpB,ctx);
          spawnVoxelDebris(b,i,tmpA,tmpB,o.debrisScale||1,2);
          budget--;
        }
        if(dustBudget.n>0&&rand()<0.08){
          voxelWorldCenter(b,i,tmpA);
          emitDust(tmpA.x,tmpA.y,tmpA.z,0.8+radius*0.7,dustColorFor(b,i),0.5);
          dustBudget.n--;
        }
        const wasGlass=palKind[b.vox[i]]===KIND.GLASS;
        if(removeVoxel(b,i)){removed++;if(wasGlass)glassHit.push(i);}
      }
      if(glassHit.length){shatterPanesAround(b,glassHit,null);glassHit.length=0;}
    },o.only||null);
    destroyedPending+=removed;
    if(!deferEdits)processEdits(ctx);
    return removed;
  }
  const glassHit=[];

  /* A projectile bore: voxels along the ray within the radius are removed in
     order of depth while the round can beat their hardness; the first voxel
     it cannot remove stops it and takes chip damage. */
  // Keep the sorted list separate so the next shot can reuse the records
  // in lattice order, even when it visits fewer cells.
  const boreCandidates=[],borePool=[];
  function boreOrder(a,c){return a.t-c.t||a.radial-c.radial;}
  function boreBody(b,point,dir,o){
    if(!b||b.removed||!b.activeN)return 0;
    const power=o.power===undefined?0.3:o.power;
    const radius=Math.max(0.02,o.radius===undefined?0.1:o.radius);
    const length=Math.max(0.05,o.length===undefined?0.4:o.length);
    const maxVoxels=Math.max(1,o.maxVoxels===undefined?8:o.maxVoxels);
    let lx,ly,lz,ldx,ldy,ldz;
    if(b.isStatic){
      lx=point.x-b.origin.x;ly=point.y-b.origin.y;lz=point.z-b.origin.z;
      ldx=dir.x;ldy=dir.y;ldz=dir.z;
    }else{
      bodyLocalPoint(b,point.x,point.y,point.z,tmpD);lx=tmpD.x;ly=tmpD.y;lz=tmpD.z;
      const R=b.R;
      ldx=R[0]*dir.x+R[3]*dir.y+R[6]*dir.z;ldy=R[1]*dir.x+R[4]*dir.y+R[7]*dir.z;ldz=R[2]*dir.x+R[5]*dir.y+R[8]*dir.z;
    }
    const dl=Math.hypot(ldx,ldy,ldz)||1;ldx/=dl;ldy/=dl;ldz/=dl;
    const vs=b.vs;
    /* Start half a voxel before the surface so the hit voxel is included. */
    const sx=lx-ldx*vs*0.5,sy=ly-ldy*vs*0.5,sz=lz-ldz*vs*0.5;
    const ex=lx+ldx*length,ey=ly+ldy*length,ez=lz+ldz*length;
    const pad=radius+vs;
    const x0=Math.max(0,Math.floor((Math.min(sx,ex)-pad)/vs)),x1=Math.min(b.nx-1,Math.floor((Math.max(sx,ex)+pad)/vs));
    const y0=Math.max(0,Math.floor((Math.min(sy,ey)-pad)/vs)),y1=Math.min(b.ny-1,Math.floor((Math.max(sy,ey)+pad)/vs));
    const z0=Math.max(0,Math.floor((Math.min(sz,ez)-pad)/vs)),z1=Math.min(b.nz-1,Math.floor((Math.max(sz,ez)+pad)/vs));
    const total=length+vs*0.5;
    boreCandidates.length=0;
    const rr=radius+vs*0.42;
    for(let y=y0;y<=y1;y++)for(let z=z0;z<=z1;z++)for(let x=x0;x<=x1;x++){
      const i=(y*b.nz+z)*b.nx+x;if(!b.vox[i])continue;
      const cx=(x+0.5)*vs-sx,cy=(y+0.5)*vs-sy,cz=(z+0.5)*vs-sz;
      const t=cx*ldx+cy*ldy+cz*ldz;
      if(t<-vs*0.5||t>total+vs*0.5)continue;
      const tt=Math.max(0,Math.min(total,t));
      const px=cx-ldx*tt,py=cy-ldy*tt,pz=cz-ldz*tt;
      const radial=sqrt(px*px+py*py+pz*pz);
      if(radial>rr)continue;
      const k=boreCandidates.length;
      const hit=borePool[k]||(borePool[k]={i:0,t:0,radial:0});
      hit.i=i;hit.t=t;hit.radial=radial;
      boreCandidates.push(hit);
    }
    boreCandidates.sort(boreOrder);
    /* A round that reaches an explosive prop ruptures it even if it cannot
       remove its metal shell. */
    if(boreCandidates.length&&b.explosive&&!b.explosive.triggered)armExplosive(b,0.12+rand()*0.3);
    let removed=0,stopAt=Infinity,energy=o.energy===undefined?power*1.6:o.energy;
    const victims=[];
    for(const c of boreCandidates){
      if(c.t>stopAt+vs*0.6)break;
      const kind=palKind[b.vox[c.i]],h=kindHardness[kind];
      const edge=c.radial/rr;
      if(h<power*(1-edge*0.35)&&energy>0&&removed+victims.length<maxVoxels){
        victims.push(c.i);
        energy-=h*0.45+0.04;
        continue;
      }
      /* Resisting voxel: accumulate damage, and block the bore near its axis. */
      if(!b.dmg)b.dmg=new Uint8Array(b.count);
      const gain=255*(o.chip===undefined?0.24:o.chip)*Math.pow(Math.min(1.6,power/Math.max(0.01,h)),2)*(1-edge*0.6);
      const next=b.dmg[c.i]+gain;
      if(next>=255&&removed+victims.length<maxVoxels){victims.push(c.i);energy-=h*0.4;}
      else{
        recordDamage(b,c.i,next);
        if(next>140)setVoxelTint(b,c.i,Math.min(120,(next-130)|0));
      }
      /* It blocks the round if the bore axis passes through its cube. */
      if((c.radial<=vs*0.55||edge<0.7)&&c.t<stopAt)stopAt=c.t;
    }
    const back=tmpC.set(-dir.x,-dir.y,-dir.z);
    let debris=o.debris===undefined?6:o.debris;
    let glassBroken=0;
    for(const i of victims){
      if(!b.vox[i])continue;
      if(palKind[b.vox[i]]===KIND.GLASS)glassBroken++;
      voxelWorldCenter(b,i,tmpA);
      if(debris>0){
        const speed=2+power*5;
        tmpB.set(back.x*speed+(rand()-0.5)*3,back.y*speed+1+rand()*2.5,back.z*speed+(rand()-0.5)*3);
        if(!b.isStatic)tmpB.add(pointVelocity(b,tmpA,tmpE));
        spawnVoxelDebris(b,i,tmpA,tmpB,0.8,1);
        debris--;
      }
      if(kindHardness[palKind[b.vox[i]]]>0.7&&rand()<0.5)
        for(let s=0;s<3;s++)emitSpark(tmpA.x,tmpA.y,tmpA.z,back.x*4+(rand()-0.5)*4,back.y*4+rand()*3,back.z*4+(rand()-0.5)*4);
      const wasGlass=palKind[b.vox[i]]===KIND.GLASS;
      if(removeVoxel(b,i)){removed++;if(wasGlass)glassHit.push(i);}
    }
    if(glassHit.length){
      tmpC.set(dir.x,dir.y,dir.z);
      glassBroken+=shatterPanesAround(b,glassHit,tmpC);glassHit.length=0;
    }
    if(o.dust!==false&&(removed||boreCandidates.length)){
      const idx=boreCandidates.length?boreCandidates[0].i:-1;
      const col=idx>=0&&b.vox[idx]?dustColorFor(b,idx):dustDefault;
      emitDust(point.x-dir.x*0.08,point.y-dir.y*0.08,point.z-dir.z*0.08,0.25+radius*1.4+removed*0.02,col,0.45);
    }
    destroyedPending+=removed;
    if(glassBroken&&options.onShatter)options.onShatter(point,glassBroken);
    if(!b.isStatic&&o.impulse){
      applyImpulseAt(b,point.x,point.y,point.z,dir.x*o.impulse,dir.y*o.impulse,dir.z*o.impulse);
      clampBodySpeed(b,MAX_LINEAR_SPEED,MAX_ANGULAR_SPEED);wakeBody(b);
    }
    processEdits(null);
    return removed;
  }

  /* Teardown-style explosion: ragged material-aware crater, scorched rim,
     pressure impulse on everything nearby, fire, debris and a smoke column. */
  function explode(center,o){
    o=o||{};
    const radius=o.radius===undefined?2.4:o.radius;
    const power=o.power===undefined?1:o.power;
    const impulse=o.impulse===undefined?1:o.impulse;
    // Release all fragments before sampling pressure. A body torn out by
    // the crater must receive the same single pulse as nearby loose rubble.
    const removed=carveSphere(center,radius,{power,impulse:0,scorch:o.scorch!==false,
      debrisBudget:o.debrisBudget===undefined?240:o.debrisBudget,debrisSpeed:o.debrisSpeed||(7+radius*3.5),
      chip:0.75,dust:o.dust===undefined?10:o.dust});
    // Finish opening vents and tearing the rim before testing line of sight.
    const ctx={center,radius,power,impulse,stamp:++blastStamp,debrisSpeed:8+radius*3,deferImpulse:true};
    let blown=0;
    if(o.pressure!==false){
      blown=pressureWave(center,radius,power,ctx);
      ripFragments(center,radius,power,ctx);
    }
    if(impulse)for(const b of dynamicBodies)applyBlastToBody(b,ctx);
    kickDebris(center,radius*2.2,impulse*(6+radius*2));
    if(o.fire!==0){
      const chance=o.fire===undefined?0.35:o.fire;
      ignite(center,radius*1.15,chance);
    }
    if(o.effects!==false)explosionEffects(center,radius,removed);
    return removed+blown;
  }
  function kickDebris(center,reach,speed){
    if(!speed)return;
    for(let k=0;k<debrisCount;k++){
      if(!dstate[k])continue;
      const dx=dpx[k]-center.x,dy=dpy[k]-center.y,dz=dpz[k]-center.z;
      const d2=dx*dx+dy*dy+dz*dz;
      if(d2>reach*reach||d2<1e-8)continue;
      const d=sqrt(d2);
      if(dstate[k]===2)restingChips--;
      const f=(1-d/reach)*speed;
      dvx[k]+=dx/d*f;dvy[k]+=(dy/d+0.6)*f;dvz[k]+=dz/d*f;dstate[k]=1;
    }
    debrisDirty=true;
  }
  function explosionEffects(center,radius,removed){
    flashLight(center.x,center.y+0.4,center.z,0xffb060,2.2+radius*0.55,radius*5,0.3+radius*0.04);
    const height=center.y-groundY;
    if(height<radius*0.9)addScorch(center.x,center.z,radius*2.6*(1-height/(radius*1.1)));
    const fireballs=10+Math.min(14,radius*4)|0;
    for(let n=0;n<fireballs;n++){
      const a=rand()*6.283,e=rand()*1.2-0.2,s=radius*(0.4+rand()*0.6);
      emitSprite(glowPool,center.x,center.y,center.z,Math.cos(a)*Math.cos(e)*s*2.4,Math.sin(e)*s*2.4+1,
        Math.sin(a)*Math.cos(e)*s*2.4,radius*(0.7+rand()*0.6),radius*0.8,0.32+rand()*0.3,
        1,0.55+rand()*0.3,0.18,0.95,3.2,1.5);
    }
    const smokes=8+Math.min(18,radius*5+removed*0.02)|0;
    for(let n=0;n<smokes;n++){
      const a=rand()*6.283,s=radius*0.9*rand();
      emitSprite(smokePool,center.x+Math.cos(a)*s,center.y+rand()*radius*0.6,center.z+Math.sin(a)*s,
        Math.cos(a)*(1+rand()*2),1.2+rand()*2.2,Math.sin(a)*(1+rand()*2),radius*(0.8+rand()*0.7),
        radius*0.55,3.5+rand()*3.5,0.18+rand()*0.1,0.17+rand()*0.09,0.16+rand()*0.08,0.62,0.9,0.7);
    }
    if(center.y-groundY<radius*1.2){
      for(let n=0;n<12;n++){
        const a=n/12*6.283+rand()*0.4;
        emitSprite(smokePool,center.x+Math.cos(a)*radius*0.6,groundY+0.25,center.z+Math.sin(a)*radius*0.6,
          Math.cos(a)*(5+rand()*4),0.4+rand()*0.6,Math.sin(a)*(5+rand()*4),radius*0.7,radius*0.9,
          2.2+rand()*1.8,0.5,0.47,0.42,0.42,2.2,0.12);
      }
    }
    for(let n=0;n<26;n++){
      const a=rand()*6.283,e=rand()*1.4-0.2,s=8+rand()*16;
      emitSpark(center.x,center.y,center.z,Math.cos(a)*Math.cos(e)*s,Math.sin(e)*s,Math.sin(a)*Math.cos(e)*s);
    }
  }

  /* ---------------------------------------------------------------------
     Beyond carving.

     Glass panes shatter as a whole: removing one glass voxel brings down the
     connected pane it belonged to. */
  const paneStack=[];
  function shatterPanesAround(b,removed,dir){
    if(!removed.length)return 0;
    ensureMark(b);
    const epoch=nextMarkEpoch(),mark=b.mark,vox=b.vox,nx=b.nx,ny=b.ny,nz=b.nz,layer=b.layer;
    let total=0;
    for(const r of removed){
      const x=r%nx,z=((r/nx)|0)%nz,y=(r/layer)|0;
      for(let n=0;n<6;n++){
        let j;
        if(n===0){if(x===0)continue;j=r-1;}else if(n===1){if(x===nx-1)continue;j=r+1;}
        else if(n===2){if(z===0)continue;j=r-nx;}else if(n===3){if(z===nz-1)continue;j=r+nx;}
        else if(n===4){if(y===0)continue;j=r-layer;}else{if(y===ny-1)continue;j=r+layer;}
        if(!vox[j]||palKind[vox[j]]!==KIND.GLASS||mark[j]===epoch)continue;
        paneStack.length=0;paneStack.push(j);mark[j]=epoch;
        const pane=[];
        while(paneStack.length&&pane.length<700){
          const i=paneStack.pop();pane.push(i);
          const px=i%nx,pz=((i/nx)|0)%nz,py=(i/layer)|0;
          const tryN=k=>{if(vox[k]&&palKind[vox[k]]===KIND.GLASS&&mark[k]!==epoch){mark[k]=epoch;paneStack.push(k);}};
          if(px>0)tryN(i-1);if(px<nx-1)tryN(i+1);if(pz>0)tryN(i-nx);if(pz<nz-1)tryN(i+nx);
          if(py>0)tryN(i-layer);if(py<ny-1)tryN(i+layer);
        }
        const chipEvery=Math.max(1,Math.floor(pane.length/40));
        for(let k=0;k<pane.length;k++){
          const i=pane[k];
          if(k%chipEvery===0){
            voxelWorldCenter(b,i,tmpA);pointVelocity(b,tmpA,tmpB);
            if(dir){tmpB.x+=dir.x*(1.5+rand()*2);tmpB.y+=dir.y*(1.5+rand()*2);tmpB.z+=dir.z*(1.5+rand()*2);}
            tmpB.x+=(rand()-0.5)*1.2;tmpB.z+=(rand()-0.5)*1.2;
            spawnVoxelDebris(b,i,tmpA,tmpB,0.9,2);
          }
          if(removeVoxel(b,i))total++;
        }
      }
    }
    if(total&&options.onShatter){voxelWorldCenter(b,removed[0],tmpA);options.onShatter(tmpA,total);}
    destroyedPending+=total;
    return total;
  }
  const glassVictims=[];

  /* Confined blasts. The explosion floods the air of the structure it went
     off inside: its overpressure is its energy over the reached volume
     (halved when the space vents outside), attenuated with path distance and
     never weaker than the free-air blast. Surfaces it reaches blow out when
     the pressure beats their material, so a rocket through a window clears
     every pane, door and timber wall in the house. */
  const PRESSURE_CELLS=9000;
  let pressureQueue=new Int32Array(PRESSURE_CELLS+64),pressureDepth=new Float32Array(PRESSURE_CELLS+64);
  function blowoutStrength(kind){const h=kindHardness[kind];return 6000+1.2e6*h*h;}
  function pressureWave(center,radius,power,ctx){
    staticBodiesOverlapping(center.x,center.y,center.z,center.x,center.y,center.z,nearStatic);
    let st=null,start=-1,best=Infinity;
    for(const cand of nearStatic){
      const vs=cand.vs,gx=floor((center.x-cand.origin.x)/vs),gy=floor((center.y-cand.origin.y)/vs),
        gz=floor((center.z-cand.origin.z)/vs);
      if(gx<0||gy<0||gz<0||gx>=cand.nx||gy>=cand.ny||gz>=cand.nz)continue;
      const i=(gy*cand.nz+gz)*cand.nx+gx;
      if(cand.vox[i])continue;
      const volume=cand.nx*cand.ny*cand.nz;
      if(volume<best){best=volume;st=cand;start=i;}
    }
    if(!st)return 0;
    ensureMark(st);
    const epoch=nextMarkEpoch(),mark=st.mark,vox=st.vox,nx=st.nx,ny=st.ny,nz=st.nz,layer=st.layer,vs=st.vs;
    const maxDepth=radius*5;
    let head=0,tail=0,vented=false;
    pressureQueue[tail]=start;pressureDepth[tail]=0;tail++;mark[start]=epoch;
    const boundary=[];
    while(head<tail){
      const i=pressureQueue[head],d=pressureDepth[head];head++;
      const x=i%nx,z=((i/nx)|0)%nz,y=(i/layer)|0;
      for(let n=0;n<6;n++){
        let j,out=false;
        if(n===0){if(x===0)out=true;else j=i-1;}else if(n===1){if(x===nx-1)out=true;else j=i+1;}
        else if(n===2){if(z===0)out=true;else j=i-nx;}else if(n===3){if(z===nz-1)out=true;else j=i+nx;}
        else if(n===4){if(y===0)continue;j=i-layer;}else{if(y===ny-1)out=true;else j=i+layer;}
        if(out){vented=true;continue;}
        if(mark[j]===epoch)continue;
        mark[j]=epoch;
        if(vox[j]){boundary.push(j,d+vs,n);continue;}
        if(d+vs>maxDepth||tail>=PRESSURE_CELLS)continue;
        pressureQueue[tail]=j;pressureDepth[tail]=d+vs;tail++;
      }
    }
    const volume=max(1,tail*vs*vs*vs);
    const energy=power*1.2e7;
    const confined=energy/volume*(vented?0.5:1);
    let blown=0;
    const dirs=[[-1,0,0],[1,0,0],[0,0,-1],[0,0,1],[0,-1,0],[0,1,0]];
    for(let k=0;k<boundary.length;k+=3){
      const i=boundary[k],d=boundary[k+1],n=boundary[k+2];
      if(!vox[i])continue;
      const direct=energy/(6.283*d*d*d+50);
      const p=max(confined*exp(-d/(radius*2)),direct);
      const kind=palKind[vox[i]];
      if(p<blowoutStrength(kind)*(0.85+0.3*hash01(i*7+st.id)))continue;
      const dv=dirs[n],speed=min(22,3+p/blowoutStrength(kind)*2.5);
      voxelWorldCenter(st,i,tmpA);
      tmpB.set(dv[0]*speed+(rand()-0.5)*2,dv[1]*speed+rand()*2,dv[2]*speed+(rand()-0.5)*2);
      if(blown<220||rand()<0.25)spawnVoxelDebris(st,i,tmpA,tmpB,1,kind===KIND.GLASS?2:1);
      if(removeVoxel(st,i))blown++;
      if(kind===KIND.GLASS){glassVictims.length=0;glassVictims.push(i);
        tmpC.set(dv[0],dv[1],dv[2]);shatterPanesAround(st,glassVictims,tmpC);}
    }
    destroyedPending+=blown;
    /* Loose bodies in the flooded air are thrown by the same pressure. */
    if(ctx.impulse&&confined>2000)for(const b of dynamicBodies){
      if(b.removed||b.maxX<st.minX||b.minX>st.maxX||b.maxZ<st.minZ||b.minZ>st.maxZ)continue;
      const gx=floor((b.pos.x-st.origin.x)/vs),gy=floor((b.pos.y-st.origin.y)/vs),gz=floor((b.pos.z-st.origin.z)/vs);
      if(gx<0||gy<0||gz<0||gx>=nx||gy>=ny||gz>=nz||mark[(gy*nz+gz)*nx+gx]!==epoch)continue;
      tmpA.subVectors(b.pos,center);const d=max(0.5,tmpA.length());tmpA.multiplyScalar(1/d);
      const j=ctx.impulse*min(confined,2e5)*0.004*Math.cbrt(b.mass);
      applyImpulseAt(b,b.pos.x,b.pos.y,b.pos.z,tmpA.x*j,(tmpA.y+0.3)*j,tmpA.z*j);
      clampBodySpeed(b,30,15);wakeBody(b);
    }
    processEdits(ctx);
    return blown;
  }

  /* Crater ejecta: brittle material at the rim tears off as small rigid
     chunks thrown by the blast, instead of only vanishing into chips. */
  function ripFragments(center,radius,power,ctx){
    let ripped=0;
    forBodiesNear(center,radius*1.6,b=>{
      if(!b.isStatic||ripped>=6)return;
      const rim=[];
      forVoxelsInSphere(b,center,radius*1.5,(i,d)=>{
        if(d<radius*0.55)return;
        const kind=palKind[b.vox[i]];
        if(!kindBrittle[kind]||kind===KIND.GLASS||kindHardness[kind]>power*1.05)return;
        rim.push(i);
      });
      if(rim.length<24)return;
      const pieces=Math.min(6-ripped,1+Math.floor(rim.length/60));
      // The rim contains unique indices. Mark consumed slots in place so
      // successive seeds keep their original distribution without a Set.
      const vs=b.vs;
      for(let p=0;p<pieces;p++){
        const seed=rim[Math.floor(rand()*rim.length)];
        if(seed<0)continue;
        const sx=seed%b.nx,sz=((seed/b.nx)|0)%b.nz,sy=(seed/b.layer)|0;
        const reach=Math.max(1,Math.round((0.28+rand()*0.3)/vs));
        const cells=[];
        for(let k=0;k<rim.length;k++){
          const i=rim[k];if(i<0)continue;
          const x=i%b.nx,z=((i/b.nx)|0)%b.nz,y=(i/b.layer)|0;
          if(Math.abs(x-sx)<=reach&&Math.abs(y-sy)<=reach&&Math.abs(z-sz)<=reach){cells.push(i);rim[k]=-1;}
        }
        if(cells.length<4)continue;
        const piece=releaseIsland(b,cells,ctx);
        if(!b.editSeedsFrom)b.editSeedsFrom=[];
        for(const i of cells)b.editSeedsFrom.push(i);
        editBodies.add(b);
        if(piece){ripped++;splitComponents(piece,ctx);}
      }
    });
    processEdits(ctx);
    return ripped;
  }
  /* Split a body into all of its connected components. */
  function splitComponents(b,ctx){
    if(b.removed||b.isStatic||!b.activeN)return;
    reserveFlood(b.activeN);
    const left=findMajority(b);
    if(left===0){b.connectedCells=b.activeN;return;}
    ensureMark(b);
    const epoch=nextMarkEpoch(),mark=b.mark,components=[];
    let used=0;
    for(let k=0;k<b.indexCount&&used<(left>0?left:b.activeN);k++){
      const seed=b.occupied[k];if(mark[seed]===epoch||(left>0&&!outsideMajority(b,seed)))continue;
      const start=used;
      used=collectConnected(b,seed,epoch,start,false);
      components.push(componentCells.subarray(start,used));
    }
    if(left<0&&components.length<2){b.connectedCells=b.activeN;return;}
    components.sort((a,c)=>c.length-a.length);
    for(let k=left>0?0:1;k<components.length;k++)releaseIsland(b,components[k],ctx,true);
    b.connectedCells=b.activeN;
    if(!b.removed&&b.massDirty)prepareDynamicAfterEdit(b);
  }

  const fractureSeeds=new Float64Array(7*3);
  const fractureOffsets=new Int32Array(7);
  let fractureLabels=new Uint8Array(4096),fractureCells=new Int32Array(4096);
  function reserveFracture(n){
    if(n<=fractureCells.length)return;
    fractureLabels=new Uint8Array(n);fractureCells=new Int32Array(n);
  }
  function nearestSolid(b,point,occupied=b.occupied){
    const {vs,nx,nz,indexCount}=b;
    let nearest=occupied[0],nd=Infinity,row=-nx,dy2=0,dz2=0;
    for(let j=0;j<indexCount;j++){
      const i=occupied[j];
      if(i>=row+nx){
        const line=(i/nx)|0,y=(line/nz)|0;
        const dy=(y+0.5)*vs-point.y,dz=(line-y*nz+0.5)*vs-point.z;
        row=line*nx;dy2=dy*dy;dz2=dz*dz;
      }
      if(dy2+dz2>=nd)continue;
      const dx=(i-row+0.5)*vs-point.x;
      const d=dx*dx+dy2+dz2;if(d<nd){nd=d;nearest=i;}
    }
    return nearest;
  }
  function labelFractures(b,occupied,indexCount,pieces){
    const {vs,nx,nz}=b,seeds=fractureSeeds;
    let row=-nx,y=0,z=0;
    for(let j=0;j<indexCount;j++){
      const i=occupied[j];
      if(i>=row+nx){
        const line=(i/nx)|0,gy=(line/nz)|0;
        row=line*nx;y=(gy+0.5)*vs;z=(line-gy*nz+0.5)*vs;
      }
      const x=(i-row+0.5)*vs;
      let bestK=0,bestD=Infinity;
      for(let k=0;k<pieces;k++){
        const dx=x-seeds[k*3],dy=y-seeds[k*3+1],dz=z-seeds[k*3+2];
        const dist=dx*dx+dy*dy+dz*dz;
        // Jitter is bounded. Distant seeds cannot win even at its minimum.
        if(dist-1.5*vs*vs>bestD)continue;
        const d=dist+(hash01(i*13+k*7919)-0.5)*vs*vs*3;
        if(d<bestD){bestD=d;bestK=k;}
      }
      fractureLabels[j]=bestK;fractureOffsets[bestK]++;
    }
  }
  // Stable counting sort into one reusable array. Each piece is a view,
  // so a shattering tower needs no growing arrays of boxed cell indices.
  function fractureGroups(b,point,pieces){
    const {vs,nx,nz,layer,occupied,indexCount}=b;
    reserveFracture(indexCount);
    for(let k=0;k<pieces;k++){
      const i=k===0?nearestSolid(b,point):occupied[floor(rand()*indexCount)];
      fractureSeeds[k*3]=(i%nx+0.5)*vs;
      fractureSeeds[k*3+1]=((i/layer|0)+0.5)*vs;
      fractureSeeds[k*3+2]=(((i/nx)|0)%nz+0.5)*vs;
    }
    fractureOffsets.fill(0);
    labelFractures(b,occupied,indexCount,pieces);
    return partitionFractures(occupied,indexCount,pieces);
  }
  function partitionFractures(occupied,indexCount,pieces){
    const groups=[];
    let offset=0;
    for(let k=0;k<pieces;k++){
      const next=offset+fractureOffsets[k];
      groups.push(fractureCells.subarray(offset,next));
      fractureOffsets[k]=offset;offset=next;
    }
    for(let j=0;j<indexCount;j++)fractureCells[fractureOffsets[fractureLabels[j]]++]=occupied[j];
    return groups.sort((a,c)=>c.length-a.length);
  }

  /* Separate at most seven groups with internal impulse pairs. The
     shared application point is biased toward the strike, so off-centre
     hits impart spin without creating net linear or angular momentum.
     Mass weighting bounds each change in speed by sep. Limit the lever
     arm to 0.3 voxel even for a splinter at the far end of a long beam. */
  function separateFragments(parts,px,py,pz,mass,sep){
    for(let i=1;i<parts.length;i++){
      const a=parts[i];if(a.removed)continue;
      for(let j=0;j<i;j++){
        const b=parts[j];if(b.removed)continue;
        const dx=a.pos.x-b.pos.x,dy=a.pos.y-b.pos.y,dz=a.pos.z-b.pos.z;
        const d=sqrt(dx*dx+dy*dy+dz*dz);
        if(d<1e-8)continue;
        const scale=sep*a.mass*b.mass/(mass*d);
        const mx=b.pos.x+dx*0.5,my=b.pos.y+dy*0.5,mz=b.pos.z+dz*0.5;
        const rx=px-mx,ry=py-my,rz=pz-mz;
        const t=min(0.25,0.3*a.vs/max(1e-8,sqrt(rx*rx+ry*ry+rz*rz)));
        const x=mx+t*rx,y=my+t*ry,z=mz+t*rz;
        applyImpulseAt(a,x,y,z,dx*scale,dy*scale,dz*scale);
        applyImpulseAt(b,x,y,z,-dx*scale,-dy*scale,-dz*scale);
      }
    }
  }
  const fracturePoint=new THREE.Vector3();
  /* Brittle fracture: a masonry section that hits hard cracks into several
     rigid pieces along jittered Voronoi cells seeded around the impact. */
  function fractureBody(b,point,energy){
    if(b.removed||b.isStatic||b.activeN<48||b.fractureCooldown>0)return false;
    const kind=bodyMaterial(b).kind;
    if(!kindBrittle[kind])return false;
    const work=voxelWork(kind,b.vs)*b.activeN;
    if(energy<work*0.08)return false;
    if(kind===KIND.GLASS){shatterBodyToDebris(b,2);removeDynamicBody(b,false);return true;}
    const pieces=clamp(Math.round(2+Math.log2(1+energy/(work*0.08))),2,7);
    bodyLocalPoint(b,point.x,point.y,point.z,tmpD);
    const first=b.occupied[0];
    const groups=fractureGroups(b,tmpD,pieces);
    fracturePoint.copy(point);
    const mass=b.mass,sep=min(3,sqrt(energy/mass)*0.35);
    const parts=[];
    for(let k=1;k<groups.length;k++){
      if(groups[k].length<1)continue;
      const piece=releaseIsland(b,groups[k],null,false,0,true);
      if(!piece)continue;
      parts.push(piece);
    }
    if(b.removed)return true;
    // All other groups have moved. The retained group is already in
    // lattice order, so reuse it instead of filtering the old grid again.
    b.occupied.set(groups[0]);b.indexCount=groups[0].length;
    prepareDynamicAfterEdit(b);
    parts.push(b);
    separateFragments(parts,fracturePoint.x,fracturePoint.y,fracturePoint.z,mass,sep);
    for(const piece of parts){
      if(piece.removed)continue;
      piece.fractureCooldown=0.6;
      splitComponents(piece,null);
    }
    emitCollapseDust(fracturePoint,Math.cbrt(energy/1000),dustColorFor(b,first));
    return true;
  }

  /* Crush the layers of a body facing an impact: the energy pays for the
     voxels nearest the contact plane (an O(n) projection histogram). */
  let crushHist=new Int32Array(512),crushCost=new Float64Array(512);
  /* n points from the other side toward this body; its contact side faces -n. */
  /* Pancaking. A massive section strikes with its contact-side layers. Whole
     layers fail in compression, which costs far less than pulverising each
     voxel (slabs shear off their walls), and the strike's energy pays for as
     many as it can. The section keeps the rest as speed and falls into the
     space they occupied; a floor it cannot afford arrests the fall like any
     other impact. Part of each crushed layer spills out as rubble chunks so
     a collapse leaves a pile rather than only dust. */
  const CRUSH_WORK=0.3,RUBBLE_PER_CRUSH=5,CRUSH_LIMIT=4500;
  const crushRubble=new Int32Array(CRUSH_LIMIT),crushWork=new Float64Array(KIND_PROPS.length);
  let crushDepth=new Float64Array(4096);
  let crushMin=0;
  function projectLayers(b,indices,count,lnx,lny,lnz){
    const {nx:bnx,nz:bnz,vox,vs}=b;
    let lo=Infinity,hi=-Infinity;
    if(crushDepth.length<vox.length)crushDepth=new Float64Array(vox.length);
    // Cells are ordered by X within each row. Cache its Y and Z
    // projections without changing the order of the floating point sum.
    let row=-bnx,dy=0,dz=0;
    for(let k=0;k<count;k++){
      const i=indices[k];
      if(i>=row+bnx){
        const line=(i/bnx)|0,y=(line/bnz)|0;
        row=line*bnx;dy=(y+0.5)*lny;dz=(line-y*bnz+0.5)*lnz;
      }
      const p=crushDepth[i]=(i-row+0.5)*lnx+dy+dz;
      if(p<lo)lo=p;if(p>hi)hi=p;
    }
    const bins=max(1,Math.ceil(hi-lo)+1);
    if(crushHist.length<bins){
      crushHist=new Int32Array(bins*2);crushCost=new Float64Array(bins*2);
    }
    crushHist.fill(0,0,bins);crushCost.fill(0,0,bins);
    for(let k=1;k<crushWork.length;k++)crushWork[k]=voxelWork(k,vs);
    for(let k=0;k<count;k++){
      const i=indices[k],p=vox[i];
      const layer=(crushDepth[i]-lo)|0;
      crushHist[layer]++;
      crushCost[layer]+=crushWork[palKind[p]];
    }
    crushMin=lo;
    return bins;
  }
  function crushBody(b,im,nx,ny,nz,share){
    const vs=b.vs,energy=im.energy*share;
    const fill=b.activeN*vs*vs*vs/(8*b.halfX*b.halfY*b.halfZ);
    const resistance=CRUSH_WORK*(1+8*fill*fill);
    const limit=min(CRUSH_LIMIT,b.activeN-8);
    if(limit<40)return 0;
    const R=b.R;
    const lnx=R[0]*nx+R[3]*ny+R[6]*nz,lny=R[1]*nx+R[4]*ny+R[7]*nz,lnz=R[2]*nx+R[5]*ny+R[8]*nz;
    const vox=b.vox,bnx=b.nx,bnz=b.nz,layer=b.layer;
    const indices=b.occupied,count=b.indexCount;
    const bins=projectLayers(b,indices,count,lnx,lny,lnz),lo=crushMin;
    // Shearing a slab off sparse columns costs less than crushing the
    // same slab backed by solid material. Charge for the bearing fraction
    // of each layer, with a floor for breaking up unsupported spans.
    let cutoff=0,acc=0,work=0;
    while(cutoff<bins){
      const count=crushHist[cutoff],behind=cutoff+1<bins?crushHist[cutoff+1]:0;
      const bearing=count?min(1,behind/count):0;
      const cost=crushCost[cutoff]*resistance*(0.2+0.8*bearing);
      if(acc+count>limit||work+cost>energy)break;
      acc+=count;work+=cost;cutoff++;
    }
    if(acc<40)return 0;
    const spent=work/energy;
    /* Rubble: a few cube neighbourhoods of the crushed layers break away. */
    // Partition in lattice order. Every cell below the cutoff will be
    // released as rubble or crushed, so mass integration can reuse the
    // survivors without a second pass over the entire falling section.
    let rubble=0,crushed=0,kept=0;
    for(let k=0;k<count;k++){
      const i=indices[k];
      if(crushDepth[i]-lo<cutoff)crushRubble[crushed++]=i;
      else indices[kept++]=i;
    }
    if(dynamicBodies.length<MAX_BODIES-60){
      const reach=max(1,Math.round(0.45/vs));
      for(let p=0;p<RUBBLE_PER_CRUSH&&crushed;p++){
        const seed=crushRubble[floor(rand()*crushed)];
        if(!vox[seed])continue;
        const sx=seed%bnx,sz=((seed/bnx)|0)%bnz,sy=(seed/layer)|0;
        const cells=[];
        for(let y=max(0,sy-reach);y<=min(b.ny-1,sy+reach);y++)
          for(let z=max(0,sz-reach);z<=min(bnz-1,sz+reach);z++)
            for(let x=max(0,sx-reach);x<=min(bnx-1,sx+reach);x++){
              const i=(y*bnz+z)*bnx+x;
              if(vox[i]&&crushDepth[i]-lo<cutoff)cells.push(i);
            }
        if(cells.length<4)continue;
        const piece=releaseIsland(b,cells,null);
        if(!piece)continue;
        rubble++;
        (b.editSeedsFrom||(b.editSeedsFrom=[])).push(...cells);
        editBodies.add(b);
        /* Spill outward from the footprint, across the strike normal. */
        bodyCentre(b,tmpA);
        let ox=piece.pos.x-tmpA.x,oy=piece.pos.y-tmpA.y,oz=piece.pos.z-tmpA.z;
        const along=ox*nx+oy*ny+oz*nz;ox-=nx*along;oy-=ny*along;oz-=nz*along;
        const l=Math.hypot(ox,oy,oz)||1,sp=2+rand()*4;
        piece.vel.x+=ox/l*sp;piece.vel.y+=oy/l*sp;piece.vel.z+=oz/l*sp;
        piece.angVel.set((rand()-0.5)*4,(rand()-0.5)*4,(rand()-0.5)*4);
        piece.impactCooldown=0.3;
      }
    }
    let removed=0,chips=0;
    const chipEvery=max(1,floor(acc/160));
    // Rubble indices are unique and ordered. Dynamic grids have no
    // collision boxes or integrity bonds. Keep the individual edit order
    // for chips and connectivity, but notify the body just once.
    const seeds=b.editSeedsFrom||(b.editSeedsFrom=[]),tint=b.tint,dmg=b.dmg;
    for(let k=0;k<crushed;k++){
      const i=crushRubble[k];
      if(!vox[i])continue;
      if(removed%chipEvery===0&&chips<160){
        voxelWorldCenter(b,i,tmpA);pointVelocity(b,tmpA,tmpB);
        tmpB.x+=(rand()-0.5)*6;tmpB.y=abs(tmpB.y)*0.2+rand()*2;tmpB.z+=(rand()-0.5)*6;
        spawnVoxelDebris(b,i,tmpA,tmpB,1.4,1);chips++;
      }
      if(b.explosive){removeVoxel(b,i);removed++;continue;}
      vox[i]=0;
      if(dmg)dmg[i]=0;
      if(tint)tint[i]=0;
      markRenderAround(b,i%bnx,(i/layer)|0,((i/bnx)|0)%bnz);
      seeds.push(i);removed++;
    }
    if(removed&&!b.explosive){
      b.activeN-=removed;b.damaged=b.massDirty=b.pointsDirty=true;
      editBodies.add(b);
    }
    b.indexCount=kept;
    destroyedPending+=removed;
    /* The section keeps the share of its approach the crushing did not use. */
    const pre=b.preVel;
    const approach=im.swept?-im.vn:pre?-(pre.x*nx+pre.y*ny+pre.z*nz):0;
    if(approach>0.5){
      const keep=approach*sqrt(max(0,1-spent))+(b.vel.x*nx+b.vel.y*ny+b.vel.z*nz);
      b.vel.x-=nx*keep;b.vel.y-=ny*keep;b.vel.z-=nz*keep;
    }
    /* It meets the next layer within a few frames: let that strike count. */
    b.impactCooldown=0.02;
    wakeBody(b);
    impactPoint.set(im.points[0],im.points[1],im.points[2]);
    emitCollapseDust(impactPoint,min(9,Math.cbrt(removed)*0.8),dustDefault);
    if(options.onImpact)options.onImpact(im.energy*2,impactPoint);
    processEdits(null);
    return removed+rubble;
  }

  /* Rolling dust from big impacts and releases hugs the ground and spreads;
     a strike high on a structure bursts into an irregular cloud instead. */
  function emitCollapseDust(point,scale,color){
    const c=color||dustDefault;
    const count=Math.min(26,4+scale*2.2)|0;
    if(point.y>groundY+2.5){
      for(let n=0;n<count;n++){
        const a=rand()*6.283,u=rand()*2-1,h=Math.sqrt(1-u*u),sp=(0.6+rand()*1.6)*(1+scale*0.15);
        const r=rand()*scale*0.35;
        emitSprite(smokePool,point.x+Math.cos(a)*h*r,point.y+u*r*0.5,point.z+Math.sin(a)*h*r,
          Math.cos(a)*h*sp,u*sp*0.4-0.3,Math.sin(a)*h*sp,1.2+scale*0.3*rand(),0.9+scale*0.15,
          3+rand()*4,c.r*0.95,c.g*0.95,c.b*0.95,0.45,0.9,0.05);
      }
      return;
    }
    const y=groundY+0.3;
    for(let n=0;n<count;n++){
      const a=n/count*6.283+rand()*0.5,sp=2+rand()*2.5+scale*0.4;
      emitSprite(smokePool,point.x+Math.cos(a)*0.6,y+rand()*0.6,point.z+Math.sin(a)*0.6,
        Math.cos(a)*sp,0.25+rand()*0.6,Math.sin(a)*sp,1.2+scale*0.25,0.9+scale*0.15,
        4+rand()*4,c.r*0.95,c.g*0.95,c.b*0.95,0.5,0.9,0.05);
    }
  }

  /* Explosive props (barrels, propane): damaging, burning or slamming one
     arms a short fuse; detonation consumes the prop and calls back into the
     game's explosion so characters take damage too. */
  const detonations=[];
  function armExplosive(b,fuse){
    const e=b.explosive;
    if(!e||e.triggered)return;
    e.triggered=true;
    detonations.push({body:b,fuse});
  }
  function processDetonations(dt){
    for(let k=detonations.length-1;k>=0;k--){
      const d=detonations[k];
      d.fuse-=dt;
      if(d.fuse>0){
        if(!d.body.removed&&rand()<0.3){
          const p=bodyCentre(d.body,tmpA);
          emitFlame(p.x+(rand()-0.5)*0.4,p.y+0.3,p.z+(rand()-0.5)*0.4,0.4);
        }
        continue;
      }
      detonations.splice(k,1);
      const b=d.body;
      const point=bodyCentre(b,new THREE.Vector3());
      const e=b.explosive;
      if(b.activeN){
        for(let i=0;i<b.vox.length;i++)if(b.vox[i]){
          if(rand()<0.25){voxelWorldCenter(b,i,tmpA);tmpB.subVectors(tmpA,point).normalize().multiplyScalar(8+rand()*10);
            spawnVoxelDebris(b,i,tmpA,tmpB,0.8,1);}
          removeVoxel(b,i);
        }
        processEdits(null);
      }
      if(options.onDetonate)options.onDetonate(point,e);
      else explode(point,e);
    }
  }
  function bodyCentre(b,out){
    if(b.isStatic){
      const c=b.massCenter||tmpE.set(b.nx*b.vs*0.5,b.ny*b.vs*0.5,b.nz*b.vs*0.5);
      return out.set(b.origin.x+c.x,b.origin.y+c.y,b.origin.z+c.z);
    }
    return out.copy(b.pos);
  }

  /* ---------------------------------------------------------------------
     Compatibility wrappers used by combat, vehicles and tests. */
  function bodyForMesh(mesh){
    const ud=mesh&&mesh.userData;
    return ud&&(ud.voxelBody||ud.voxelChunk)||null;
  }
  function blast(epicenter,force){
    const f=Math.max(0,force||0);
    return explode(epicenter,{radius:Math.min(3.4,1.7+f*0.09),power:Math.min(1.25,0.55+f*0.05),
      impulse:Math.min(1.4,0.4+f*0.07)});
  }
  function blastStructure(st,epicenter,force){
    if(!st||!st.activeN)return 0;
    const f=Math.max(0,force||0);
    return carveSphere(epicenter,Math.min(3.4,1.7+f*0.09),{power:Math.min(1.25,0.55+f*0.05),
      impulse:Math.min(1.4,0.4+f*0.07),scorch:true,only:st,chip:0.75});
  }
  function blastChunks(epicenter,force){
    const ctx={center:epicenter,radius:Math.min(3.4,1.7+Math.max(0,force||0)*0.09),
      impulse:Math.min(1.4,0.4+Math.max(0,force||0)*0.07),stamp:++blastStamp};
    for(const b of dynamicBodies)applyBlastToBody(b,ctx);
  }
  function blastDebris(epicenter,force){
    kickDebris(epicenter,3.5,6+Math.max(0,force||0)*0.6);
    return debrisCount;
  }
  function damageAt(st,point,power,dir){
    const d=dir?new THREE.Vector3().copy(dir).normalize():new THREE.Vector3(0,-1,0);
    return boreBody(st,point,d,{power:Math.min(1.1,0.18+(power||0)*0.35),
      radius:0.08+Math.min(0.3,(power||0)*0.1),length:0.3,maxVoxels:6})>0;
  }
  function damagePath(st,point,dir,power,length,radius,maxCells){
    if(!st||!point||!dir||dir.lengthSq()<1e-8)return 0;
    const d=new THREE.Vector3().copy(dir).normalize();
    const p=Math.max(0,power||0);
    const scale=Math.max(1,Math.pow(0.68/Math.max(0.05,st.vs),2));
    return boreBody(st,point,d,{power:Math.min(1.15,0.22+p*0.2),radius:Math.max(0.05,radius||0.1),
      length:Math.max(0.1,length||0.3),maxVoxels:Math.max(1,Math.round((maxCells||8)*scale)),
      energy:2+p*1.2});
  }
  function damageChunk(mesh,dir,impulse,point,length,radius,maxCells){
    const b=bodyForMesh(mesh);
    if(!b||b.isStatic||!b.activeN)return false;
    const d=new THREE.Vector3().copy(dir||new THREE.Vector3(0,0,1)).normalize();
    const kick=Math.max(0.05,impulse||0)*90;
    if(!point){
      applyImpulseAt(b,b.pos.x,b.pos.y,b.pos.z,d.x*kick,d.y*kick,d.z*kick);
      wakeBody(b);return true;
    }
    return boreBody(b,point,d,{power:Math.min(1.1,0.2+(impulse||0)*0.08),radius:Math.max(0.06,radius||0.1),
      length:Math.max(0.12,length||0.3),maxVoxels:Math.max(2,maxCells||4),impulse:kick})>0;
  }

  /* ---------------------------------------------------------------------
     Collision points. A dynamic body collides through the lattice corners
     of its exposed faces (relative to the centre of mass). Convex corners
     and edges are kept first when a large body exceeds the point budget, so
     its support polygon is always represented. */
  let cornerMask=new Uint8Array(4096);
  const cornerClasses=[null,new Int32Array(4096),new Int32Array(4096),new Int32Array(4096)];
  const cornerCounts=new Int32Array(4);
  const POPCOUNT6=new Uint8Array(64);
  for(let m=0;m<64;m++){let c=0;for(let b=0;b<6;b++)if(m&(1<<b))c++;POPCOUNT6[m]=c;}
  function reserveCorners(n){
    if(cornerMask.length>=n)return;
    cornerMask=new Uint8Array(n);
    for(let c=1;c<=3;c++)cornerClasses[c]=new Int32Array(n);
  }
  function markFace(i,u,v,bit){
    cornerMask[i]|=bit;cornerMask[i+u]|=bit;
    cornerMask[i+v]|=bit;cornerMask[i+u+v]|=bit;
  }
  function buildBodyPoints(b){
    const nx=b.nx,ny=b.ny,nz=b.nz,vox=b.vox,layer=b.layer;
    const cx1=nx+1,cy1=ny+1,cornerCount=cx1*cy1*(nz+1);
    reserveCorners(cornerCount);
    cornerMask.fill(0,0,cornerCount);
    const row=cx1,plane=cx1*cy1,indices=b.occupied;
    let first=-nx,y=0,z=0,corner=0;
    for(let k=0;k<b.indexCount;k++){
      const i=indices[k];
      if(i>=first+nx){
        const line=(i/nx)|0;
        first=line*nx;y=(line/nz)|0;z=line-y*nz;
        corner=(z*cy1+y)*cx1;
      }
      const x=i-first,c=corner+x;
      if(!x||!vox[i-1])markFace(c,row,plane,1);
      if(x===nx-1||!vox[i+1])markFace(c+1,row,plane,2);
      if(!y||!vox[i-layer])markFace(c,1,plane,4);
      if(y===ny-1||!vox[i+layer])markFace(c+row,1,plane,8);
      if(!z||!vox[i-nx])markFace(c,1,row,16);
      if(z===nz-1||!vox[i+nx])markFace(c+plane,1,row,32);
    }
    cornerCounts.fill(0);
    for(let k=0;k<cornerCount;k++){
      const m=cornerMask[k];if(!m)continue;
      const c=min(3,POPCOUNT6[m]);
      cornerClasses[c][cornerCounts[c]++]=k;
    }
    const total=cornerCounts[1]+cornerCounts[2]+cornerCounts[3];
    const keep=min(total,MAX_BODY_POINTS);
    if(!b.points||b.points.length<keep*3){
      b.points=new Float32Array(keep*3);
      b.worldPoints=new Float32Array(keep*3);
    }
    const out=b.points;
    let n=0;
    const vs=b.vs,com=b.com;
    const emit=k=>{
      const x=k%cx1,y=((k/cx1)|0)%cy1,z=(k/(cx1*cy1))|0;
      out[n*3]=x*vs-com.x;out[n*3+1]=y*vs-com.y;out[n*3+2]=z*vs-com.z;n++;
    };
    for(let c=3;c>=1&&n<keep;c--){
      const list=cornerClasses[c],count=min(keep-n,cornerCounts[c]);
      if(!count)continue;
      const step=cornerCounts[c]/count;
      for(let s=0;s<count;s++)emit(list[floor(s*step)]);
    }
    b.pointCount=n;b.pointsDirty=false;b.worldStamp=-1;
  }
  let transformStamp=1;
  function bodyWorldPoints(b){
    if(b.pointsDirty)buildBodyPoints(b);
    if(b.worldStamp===b.transformStamp)return b.worldPoints;
    transformPoints(b.points,b.worldPoints,b.R,b.pos.x,b.pos.y,b.pos.z,b.pointCount*3);
    b.worldStamp=b.transformStamp;b.pointQueries=0;
    return b.worldPoints;
  }
  // Keep the tight loop independent of any optional state on the body.
  function transformPoints(P,W,R,px,py,pz,n){
    for(let k=0;k<n;k+=3){
      const x=P[k],y=P[k+1],z=P[k+2];
      W[k]=px+R[0]*x+R[1]*y+R[2]*z;W[k+1]=py+R[3]*x+R[4]*y+R[5]*z;W[k+2]=pz+R[6]*x+R[7]*y+R[8]*z;
    }
  }
  // Corner samples are in lattice order within each feature class.
  // Small neighbouring fragments only touch a few runs of a large slab.
  // Bound the actual Float32 samples in world space, so a rejected run
  // cannot change the contact set or its order. Share across all pairs.
  const POINT_RUN=16;
  function pointRuns(b,W,n){
    const count=Math.ceil(n/POINT_RUN)*6;
    let runs=b.pointRuns;
    if(!runs||runs.length<count)runs=b.pointRuns=new Float32Array(count);
    for(let i=0,o=0;i<n*3;i+=POINT_RUN*3,o+=6){
      let x0=W[i],x1=x0,y0=W[i+1],y1=y0,z0=W[i+2],z1=z0;
      const end=min(n*3,i+POINT_RUN*3);
      for(let j=i+3;j<end;j+=3){
        const x=W[j],y=W[j+1],z=W[j+2];
        x0=min(x0,x);x1=max(x1,x);y0=min(y0,y);y1=max(y1,y);z0=min(z0,z);z1=max(z1,z);
      }
      runs[o]=x0;runs[o+1]=x1;runs[o+2]=y0;runs[o+3]=y1;runs[o+4]=z0;runs[o+5]=z1;
    }
  }

  /* ---------------------------------------------------------------------
     Contacts. Raw contacts for one body pair are reduced to a manifold of at
     most eight points (deepest first, then farthest-point sampling with a
     normal-difference penalty) before entering the solver. */
  const RAW_STRIDE=8;
  let raw=new Float64Array(2048*RAW_STRIDE),rawCount=0,rawStatic=[],rawIndex=[];
  function pushRaw(px,py,pz,nx,ny,nz,depth,vn,sb,si){
    if((rawCount+1)*RAW_STRIDE>raw.length){const g=new Float64Array(raw.length*2);g.set(raw);raw=g;}
    const o=rawCount*RAW_STRIDE;
    raw[o]=px;raw[o+1]=py;raw[o+2]=pz;raw[o+3]=nx;raw[o+4]=ny;raw[o+5]=nz;raw[o+6]=depth;raw[o+7]=vn;
    rawStatic[rawCount]=sb;rawIndex[rawCount]=si;
    rawCount++;
  }
  const chosen=new Int32Array(MAX_MANIFOLD_POINTS+2);
  let reduceDist=new Float64Array(2048);
  let contacts=[],contactCount=0;
  function allocContact(){
    let c=contacts[contactCount];
    if(!c){c={a:null,b:null,ext:null,sb:null,si:-1,px:0,py:0,pz:0,nx:0,ny:0,nz:0,depth:0,vn:0,
      rax:0,ray:0,raz:0,rbx:0,rby:0,rbz:0,t1x:0,t1y:0,t1z:0,t2x:0,t2y:0,t2z:0,
      kn:0,kt1:0,kt2:0,jn:0,jt1:0,jt2:0,target:0,mu:0,ima:0,imb:0,lax:0,lay:0,laz:0,
      fresh:true,key:0,ia:null,ib:null,vb:null,wb:null,restitution:0,bias:0,jp:0};contacts.push(c);}
    contactCount++;
    return c;
  }
  const ZERO_INERTIA=new Float64Array(9);
  /* Warm-start cache: per body A, per other key, last step's local points. */
  const contactCache=new Map();
  const warmMaps=[],warmLists=[];
  function cacheKeyFor(other,ext){
    if(ext)return -ext.id;
    return other?other.id:0;
  }
  function findWarm(list,lx,ly,lz){
    let best=null,bestD=0.0016;
    for(let k=0;k<list.length;k+=6){
      const dx=list[k]-lx,dy=list[k+1]-ly,dz=list[k+2]-lz,d=dx*dx+dy*dy+dz*dz;
      if(d<bestD){bestD=d;best=k;}
    }
    if(best===null)return null;
    warmScratch[0]=list[best+3];warmScratch[1]=list[best+4];warmScratch[2]=list[best+5];
    return warmScratch;
  }
  const warmScratch=new Float64Array(3);
  /* Manifold selection keeps last step's contact points first (temporal
     coherence for warm starting), then fills the remaining slots by
     farthest-point sampling from them. */
  let rawLocal=new Float64Array(2048*3),rawWarm=new Float64Array(2048*3),rawHasWarm=new Uint8Array(2048);
  function emitManifold(a,b,ext,friction,restitution){
    const limit=b||ext?MAX_MANIFOLD_POINTS:MAX_MANIFOLD_POINTS+2;
    const key=cacheKeyFor(b,ext);
    if(rawLocal.length<rawCount*3){
      rawLocal=new Float64Array(rawCount*6);rawWarm=new Float64Array(rawCount*6);rawHasWarm=new Uint8Array(rawCount*2);
    }
    const R=a.R,px=a.pos.x,py=a.pos.y,pz=a.pos.z;
    const previous=contactCache.get(a.id),cached=previous&&previous.get(key);
    let warmCount=0;
    for(let k=0;k<rawCount;k++){
      const o=k*RAW_STRIDE,dx=raw[o]-px,dy=raw[o+1]-py,dz=raw[o+2]-pz;
      const lx=R[0]*dx+R[3]*dy+R[6]*dz,ly=R[1]*dx+R[4]*dy+R[7]*dz,lz=R[2]*dx+R[5]*dy+R[8]*dz;
      rawLocal[k*3]=lx;rawLocal[k*3+1]=ly;rawLocal[k*3+2]=lz;
      const warm=cached&&findWarm(cached,lx,ly,lz);
      if(warm){rawHasWarm[k]=1;rawWarm[k*3]=warm[0];rawWarm[k*3+1]=warm[1];rawWarm[k*3+2]=warm[2];warmCount++;}
      else rawHasWarm[k]=0;
    }
    let n=0;
    if(rawCount<=limit){for(let k=0;k<rawCount;k++)chosen[n++]=k;}
    else{
      if(reduceDist.length<rawCount)reduceDist=new Float64Array(rawCount*2);
      for(let k=0;k<rawCount;k++)reduceDist[k]=Infinity;
      const seedLimit=limit-2;
      if(warmCount){
        /* Strongest persisting contacts first. */
        for(let pass=0;pass<seedLimit;pass++){
          let best=-1,bestJ=-1;
          for(let k=0;k<rawCount;k++){
            if(!rawHasWarm[k]||reduceDist[k]<0)continue;
            const j=rawWarm[k*3]+raw[k*RAW_STRIDE+6]*1e-3;
            if(j>bestJ){bestJ=j;best=k;}
          }
          if(best<0)break;
          chosen[n++]=best;reduceDist[best]=-1;
        }
      }
      if(!n){
        let deepest=0;
        for(let k=1;k<rawCount;k++)if(raw[k*RAW_STRIDE+6]>raw[deepest*RAW_STRIDE+6])deepest=k;
        chosen[n++]=deepest;reduceDist[deepest]=-1;
      }
      const updateFrom=s=>{
        const lo=s*RAW_STRIDE,x=raw[lo],y=raw[lo+1],z=raw[lo+2];
        const nx=raw[lo+3],ny=raw[lo+4],nz=raw[lo+5];
        for(let k=0;k<rawCount;k++){
          if(reduceDist[k]<0)continue;
          const o=k*RAW_STRIDE;
          const dx=raw[o]-x,dy=raw[o+1]-y,dz=raw[o+2]-z;
          const dn=1-(raw[o+3]*nx+raw[o+4]*ny+raw[o+5]*nz);
          const d=sqrt(dx*dx+dy*dy+dz*dz)+dn*2+raw[o+6]*0.5;
          if(d<reduceDist[k])reduceDist[k]=d;
        }
      };
      for(let k=0;k<n;k++)updateFrom(chosen[k]);
      while(n<limit){
        let best=-1,bestD=1e-6;
        for(let k=0;k<rawCount;k++)if(reduceDist[k]>bestD){bestD=reduceDist[k];best=k;}
        if(best<0)break;
        chosen[n++]=best;reduceDist[best]=-1;
        if(n<limit)updateFrom(best);
      }
    }
    for(let s2=0;s2<n;s2++){
      const k=chosen[s2],o=k*RAW_STRIDE;
      const c=allocContact();
      c.a=a;c.b=b;c.ext=ext;c.sb=rawStatic[k];c.si=rawIndex[k];
      c.px=raw[o];c.py=raw[o+1];c.pz=raw[o+2];c.nx=raw[o+3];c.ny=raw[o+4];c.nz=raw[o+5];
      c.depth=raw[o+6];c.vn=raw[o+7];c.mu=friction;c.restitution=restitution;c.key=key;
      c.lax=rawLocal[k*3];c.lay=rawLocal[k*3+1];c.laz=rawLocal[k*3+2];
      if(rawHasWarm[k]){c.jn=rawWarm[k*3]*0.92;c.jt1=rawWarm[k*3+1]*0.92;c.jt2=rawWarm[k*3+2]*0.92;c.fresh=false;}
      else{c.jn=0;c.jt1=0;c.jt2=0;c.fresh=true;}
      c.jp=0;
    }
    rawCount=0;
  }
  function storeWarm(){
    // All manifolds have consumed the previous step. Recycle the maps
    // and contact lists instead of allocating a new graph every tick.
    for(const map of contactCache.values()){
      for(const list of map.values()){list.length=0;warmLists.push(list);}
      map.clear();warmMaps.push(map);
    }
    contactCache.clear();
    for(let k=0;k<contactCount;k++){
      const c=contacts[k];
      let perBody=contactCache.get(c.a.id);
      if(!perBody){perBody=warmMaps.pop()||new Map();contactCache.set(c.a.id,perBody);}
      let list=perBody.get(c.key);
      if(!list){list=warmLists.pop()||[];perBody.set(c.key,list);}
      list.push(c.lax,c.lay,c.laz,c.jn,c.jt1,c.jt2);
    }
  }

  /* Ground and static-world contacts for one body. */
  const staticNear=[];
  function generateStaticContacts(a){
    const v=a.motion.vel,w=a.motion.angVel,px=a.pos.x,py=a.pos.y,pz=a.pos.z;
    const nearGround=a.minY<groundY+0.02;
    staticBodiesOverlapping(a.minX-0.02,a.minY-0.02,a.minZ-0.02,a.maxX+0.02,a.maxY+0.02,a.maxZ+0.02,staticNear);
    let nearCount=0;
    for(const st of staticNear)if(a.minY-0.02<=st.solidTop)staticNear[nearCount++]=st;
    staticNear.length=nearCount;
    if(!nearGround&&!nearCount)return;
    const only=nearCount===1?staticNear[0]:null;
    const W=bodyWorldPoints(a),n=a.pointCount;
    rawCount=0;
    let mu=0,rest=0,muN=0;
    for(let k=0;k<n;k++){
      const x=W[k*3],y=W[k*3+1],z=W[k*3+2];
      if(nearGround&&y<groundY){
        const vy=v.y+w.z*(x-px)-w.x*(z-pz);
        pushRaw(x,y,z,0,1,0,groundY-y,vy,null,-1);
        mu+=0.8;rest+=0.08;muN++;
        continue;
      }
      const hit=staticSample;
      if(only){
        if(y<only.minY||y>=only.solidTop||x<only.minX||x>=only.maxX||
           z<only.minZ||z>=only.maxZ||!sampleVoxel(only,x,y,z,hit))continue;
      }else{
        // Multiple grids may meet at a shared face. Keep the original
        // half-open test followed by the bucket's registration order.
        let inside=false;
        for(let s=0;s<nearCount;s++){
          const st=staticNear[s];
          if(x>=st.minX&&x<st.maxX&&y>=st.minY&&y<st.solidTop&&z>=st.minZ&&z<st.maxZ){inside=true;break;}
        }
        if(!inside||!staticVoxelAt(x,y,z,null,staticBucketAt(x,z),hit))continue;
      }
      const rx=x-px,ry=y-py,rz=z-pz;
      const vx=v.x+w.y*rz-w.z*ry,vy=v.y+w.z*rx-w.x*rz,vz=v.z+w.x*ry-w.y*rx;
      const depth=escapeFromGrid(hit.body,hit.x,hit.y,hit.z,hit.fx,hit.fy,hit.fz,vx,vy,vz,structures.length>1);
      if(depth<0)continue;
      const nxv=escape.nx,nyv=escape.ny,nzv=escape.nz;
      if(nyv>0.5)noteSupport(a,hit.body,hit.index);
      const vn=vx*nxv+vy*nyv+vz*nzv;
      pushRaw(x,y,z,nxv,nyv,nzv,depth,vn,hit.body,hit.index);
      const kind=palKind[hit.body.vox[hit.index]];
      mu+=kindFriction[kind];rest+=kindRestitution[kind];muN++;
    }
    if(!rawCount)return;
    const own=bodyMaterial(a);
    emitManifold(a,null,null,Math.sqrt(Math.max(0.05,mu/muN)*own.friction),Math.max(rest/muN,own.restitution)*0.8);
  }
  /* Distinct static voxels a body bears on this step (for crushing). */
  function noteSupport(a,st,index){
    const list=a.motion.supports;
    if(list.length>=192)return;
    for(let k=0;k<list.length;k+=2)if(list[k]===st&&list[k+1]===index)return;
    list.push(st,index);
  }
  /* Supports crush under sustained load: the body's total contact force on
     the static world is shared by the distinct voxels it bears on, and any
     beyond its compressive capacity crumbles. Bedrock footings are exempt. */
  const CRUSH_FACTOR=30;
  /* Contact points sample a face sparsely, so the voxels they touch are not
     the bearing area: grow each touched support across the top surface it
     belongs to (a post's cross-section, a wall's ring) under the body. */
  const supportSeen=new Set(),supportQueue=[];
  function supportArea(b,list){
    supportSeen.clear();
    let n=0;
    for(let k=0;k<list.length;k+=2){
      const st=list[k],seed=list[k+1];
      const base=st.id*67108864;
      if(!st.vox[seed]||supportSeen.has(base+seed))continue;
      const nx=st.nx,nz=st.nz,layer=st.layer,vs=st.vs,y=(seed/layer)|0;
      const x0=Math.max(0,Math.floor((b.minX-st.origin.x)/vs)),x1=Math.min(nx-1,Math.floor((b.maxX-st.origin.x)/vs));
      const z0=Math.max(0,Math.floor((b.minZ-st.origin.z)/vs)),z1=Math.min(nz-1,Math.floor((b.maxZ-st.origin.z)/vs));
      supportSeen.add(base+seed);supportQueue.length=0;supportQueue.push(seed);n++;
      for(let q=0,grown=1;q<supportQueue.length&&grown<64;q++){
        const i=supportQueue[q],x=i%nx,z=((i/nx)|0)%nz;
        for(let d=0;d<4;d++){
          const X=x+(d===0?1:d===1?-1:0),Z=z+(d===2?1:d===3?-1:0);
          if(X<x0||X>x1||Z<z0||Z>z1)continue;
          const j=(y*nz+Z)*nx+X;
          if(!st.vox[j]||(y+1<st.ny&&st.vox[j+layer])||supportSeen.has(base+j))continue;
          supportSeen.add(base+j);supportQueue.push(j);n++;
          if(++grown>=64)break;
        }
      }
    }
    return Math.max(1,n);
  }
  function crushSupports(dt){
    let budget=200;
    for(const b of dynamicBodies){
      if(b.removed||b.sleeping||b.supportStamp!==physicsStamp||b.mass<2000)continue;
      const list=b.supportList;if(!list||!list.length)continue;
      let force=0;
      for(let k=0;k<contactCount;k++){
        const c=contacts[k];
        if(c.a===b&&!c.b&&!c.ext&&c.sb&&c.ny>0.5)force+=c.jn/dt;
      }
      /* Sustained load: a rigid contact's one-step spike when a body
         settles is momentum, not weight, so average over ~0.08 s. */
      b.supportForce=(b.supportForce||0)+(force-(b.supportForce||0))*(1-Math.exp(-dt/0.08));
      const share=b.supportForce/supportArea(b,list);
      let crushedAny=false;
      for(let k=0;k<list.length&&budget>0;k+=2){
        const st=list[k],i=list[k+1];
        if(!st.vox[i])continue;
        if(st.anchorBase&&i<st.layer)continue;
        const cap=kindBond[palKind[st.vox[i]]]*st.vs*st.vs*CRUSH_FACTOR*st.bondScale;
        if(share<cap*(st.dmg?1-st.dmg[i]/255:1))continue;
        voxelWorldCenter(st,i,tmpA);
        if(rand()<0.5){tmpB.set((rand()-0.5)*3,rand()*1.5,(rand()-0.5)*3);spawnVoxelDebris(st,i,tmpA,tmpB,1,1);}
        if(rand()<0.2)emitDust(tmpA.x,tmpA.y,tmpA.z,1+rand(),dustColorFor(st,i),0.5);
        removeVoxel(st,i);destroyedPending++;budget--;crushedAny=true;
      }
      /* A support that gave way never pushed back: refund its impulse so
         the load keeps falling instead of easing down crushed columns. */
      if(crushedAny)for(let k=0;k<contactCount;k++){
        const c=contacts[k];
        if(c.a!==b||!c.sb||c.si<0||c.sb.vox[c.si]||!c.jn)continue;
        applyContactImpulse(c,-c.nx*c.jn-c.t1x*c.jt1-c.t2x*c.jt2,-c.ny*c.jn-c.t1y*c.jt1-c.t2y*c.jt2,
          -c.nz*c.jn-c.t1z*c.jt1-c.t2z*c.jt2);
        c.jn=0;c.jt1=0;c.jt2=0;c.bias=0;
      }
    }
    if(budget<200)processEdits(null);
  }
  /* Dominant material of a body, cached until its voxels change. */
  function bodyMaterial(b){
    if(b.materialCache&&b.materialCacheN===b.activeN)return b.materialCache;
    const counts=new Float64Array(16);
    const vox=b.vox,step=Math.max(1,(vox.length/512)|0);
    for(let i=0;i<vox.length;i+=step)if(vox[i])counts[palKind[vox[i]]]++;
    let best=KIND.BRICK,bestN=-1;
    for(let k=1;k<16;k++)if(counts[k]>bestN){bestN=counts[k];best=k;}
    b.materialCache={kind:best,friction:kindFriction[best]||0.7,restitution:kindRestitution[best]||0.05};
    b.materialCacheN=b.activeN;
    return b.materialCache;
  }

  /* Points of body P inside body G's voxels (both dynamic). sign=+1 when P
     is the contact's body A. */
  // Most sampled corners miss the other body's box. Keep this scan
  // independent of the contact solver so it needs only the two sets of
  // bounds and the world positions. Retain the exact order of hits.
  const pointOffsets=new Int32Array(MAX_BODY_POINTS);
  function overlapPoints(W,n,runs,minX,maxX,minY,maxY,minZ,maxZ){
    let hits=0;
    const stride=runs?POINT_RUN*3:n*3;
    for(let i=0,o=0;i<n*3;i+=stride,o+=6){
      if(runs&&(runs[o]>maxX||runs[o+1]<minX||runs[o+2]>maxY||runs[o+3]<minY||
          runs[o+4]>maxZ||runs[o+5]<minZ))continue;
      const end=min(i+stride,n*3);
      for(let j=i;j<end;j+=3){
        const x=W[j];if(x<minX||x>maxX)continue;
        const y=W[j+1];if(y<minY||y>maxY)continue;
        const z=W[j+2];if(z<minZ||z>maxZ)continue;
        pointOffsets[hits++]=j;
      }
    }
    return hits;
  }
  function pointsIntoBody(P,G,sign){
    const W=bodyWorldPoints(P),n=P.pointCount;
    // A single pair costs less to test directly than to build bounds.
    let runs=null;
    if(n>=96){
      P.pointQueries++;
      if(P.pointQueries===2)pointRuns(P,W,n);
      if(P.pointQueries>=2)runs=P.pointRuns;
    }
    const hits=overlapPoints(W,n,runs,G.minX,G.maxX,G.minY,G.maxY,G.minZ,G.maxZ);
    if(!hits)return 0;
    const R=G.R,gx=G.pos.x,gy=G.pos.y,gz=G.pos.z,com=G.com,vs=G.vs;
    const vP=P.motion.vel,wP=P.motion.angVel,vG=G.motion.vel,wG=G.motion.angVel;
    const pS=P.motion.sleeping,gS=G.motion.sleeping;
    let found=0;
    for(let k=0;k<hits;k++){
      const j=pointOffsets[k],x=W[j],y=W[j+1],z=W[j+2];
      const dx=x-gx,dy=y-gy,dz=z-gz;
      const lx=(R[0]*dx+R[3]*dy+R[6]*dz+com.x)/vs,ly=(R[1]*dx+R[4]*dy+R[7]*dz+com.y)/vs,
        lz=(R[2]*dx+R[5]*dy+R[8]*dz+com.z)/vs;
      if(lx<0||ly<0||lz<0||lx>=G.nx||ly>=G.ny||lz>=G.nz)continue;
      const cx=lx|0,cy=ly|0,cz=lz|0;
      if(!G.vox[(cy*G.nz+cz)*G.nx+cx])continue;
      /* Relative velocity of the point with respect to G, in G's frame. */
      const rpx=x-P.pos.x,rpy=y-P.pos.y,rpz=z-P.pos.z;
      let vx=pS?0:vP.x+wP.y*rpz-wP.z*rpy,vy=pS?0:vP.y+wP.z*rpx-wP.x*rpz,vz=pS?0:vP.z+wP.x*rpy-wP.y*rpx;
      if(!gS){vx-=vG.x+wG.y*dz-wG.z*dy;vy-=vG.y+wG.z*dx-wG.x*dz;vz-=vG.z+wG.x*dy-wG.y*dx;}
      const lvx=R[0]*vx+R[3]*vy+R[6]*vz,lvy=R[1]*vx+R[4]*vy+R[7]*vz,lvz=R[2]*vx+R[5]*vy+R[8]*vz;
      const depth=escapeFromGrid(G,cx,cy,cz,lx-cx,ly-cy,lz-cz,lvx,lvy,lvz,false);
      if(depth<0)continue;
      const ex=escape.nx,ey=escape.ny,ez=escape.nz;
      let nxw=R[0]*ex+R[1]*ey+R[2]*ez,nyw=R[3]*ex+R[4]*ey+R[5]*ez,nzw=R[6]*ex+R[7]*ey+R[8]*ez;
      if(sign<0){nxw=-nxw;nyw=-nyw;nzw=-nzw;}
      /* Approach speed of A relative to B along the A-pushing normal. */
      const vrel=sign>0?(vx*nxw+vy*nyw+vz*nzw):-(vx*nxw+vy*nyw+vz*nzw);
      pushRaw(x,y,z,nxw,nyw,nzw,depth,vrel,null,-1);
      found++;
    }
    return found;
  }
  function generatePairContacts(a,b){
    rawCount=0;
    /* Test the body with fewer points into the other first; both directions
       are needed so corners and edges of either body are caught. */
    pointsIntoBody(a,b,1);
    pointsIntoBody(b,a,-1);
    if(!rawCount)return;
    const ma=bodyMaterial(a),mb=bodyMaterial(b);
    emitManifold(a,b,null,Math.sqrt(ma.friction*mb.friction),Math.max(ma.restitution,mb.restitution));
  }

  /* External OBB bodies: vehicles and legacy rigid fragments. */
  const extAdapters=new WeakMap();
  let nextExtId=1;
  const EXT_SAMPLES=[];
  for(const x of[-1,0,1])for(const y of[-1,0,1])for(const z of[-1,0,1]){
    if(x===0&&y===0&&z===0)continue;
    EXT_SAMPLES.push(x,y,z);
  }
  for(const x of[-0.5,0.5])for(const z of[-1,-0.5,0.5,1])EXT_SAMPLES.push(x,-1,z);
  function externalAdapter(mesh,settled){
    const ud=mesh&&mesh.userData;
    if(!ud||!ud.half||!ud.vel)return null;
    let ad=extAdapters.get(mesh);
    if(!ad){
      ad={id:nextExtId++,mesh,ud,R:new Float64Array(9),invIW:new Float64Array(9),
        minX:0,maxX:0,minY:0,maxY:0,minZ:0,maxZ:0,stamp:0};
      extAdapters.set(mesh,ad);
    }
    ad.stamp=physicsStamp;
    ad.settled=!!settled||!!ud.sleeping;
    ad.vel=ud.vel;ad.angVel=ud.angVel||ZERO_VECTOR;ad.pos=mesh.position;
    ad.invMass=ad.settled?0:Math.max(0,ud.invMass||0);
    quatToMatrix(mesh.quaternion,ad.R);
    const R=ad.R,h=ud.half;
    if(ad.invMass>0&&ud.invInertia){
      const ii=ud.invInertia,I=ad.invIW;
      for(let r=0;r<3;r++)for(let c=0;c<3;c++)
        I[r*3+c]=R[r*3]*ii.x*R[c*3]+R[r*3+1]*ii.y*R[c*3+1]+R[r*3+2]*ii.z*R[c*3+2];
    }else ad.invIW.fill(0);
    const ex=Math.abs(R[0])*h.x+Math.abs(R[1])*h.y+Math.abs(R[2])*h.z;
    const ey=Math.abs(R[3])*h.x+Math.abs(R[4])*h.y+Math.abs(R[5])*h.z;
    const ez=Math.abs(R[6])*h.x+Math.abs(R[7])*h.y+Math.abs(R[8])*h.z;
    const p=mesh.position;
    ad.minX=p.x-ex;ad.maxX=p.x+ex;ad.minY=p.y-ey;ad.maxY=p.y+ey;ad.minZ=p.z-ez;ad.maxZ=p.z+ez;
    return ad;
  }
  const ZERO_VECTOR=new THREE.Vector3();
  function generateExternalContacts(a,e){
    rawCount=0;
    const W=bodyWorldPoints(a),n=a.pointCount,R=e.R,h=e.ud.half,c=e.pos;
    const va=a.vel,wa=a.angVel,ve=e.vel,we=e.angVel;
    for(let k=0;k<n;k++){
      const x=W[k*3],y=W[k*3+1],z=W[k*3+2];
      if(x<e.minX||x>e.maxX||y<e.minY||y>e.maxY||z<e.minZ||z>e.maxZ)continue;
      const dx=x-c.x,dy=y-c.y,dz=z-c.z;
      const lx=R[0]*dx+R[3]*dy+R[6]*dz,ly=R[1]*dx+R[4]*dy+R[7]*dz,lz=R[2]*dx+R[5]*dy+R[8]*dz;
      const px=h.x-Math.abs(lx),py=h.y-Math.abs(ly),pz=h.z-Math.abs(lz);
      if(px<=0||py<=0||pz<=0)continue;
      let axis=0,depth=px;
      if(py<depth){axis=1;depth=py;}
      if(pz<depth){axis=2;depth=pz;}
      const s=axis===0?Math.sign(lx)||1:axis===1?Math.sign(ly)||1:Math.sign(lz)||1;
      const nxw=R[axis]*s,nyw=R[3+axis]*s,nzw=R[6+axis]*s;
      const rax=x-a.pos.x,ray=y-a.pos.y,raz=z-a.pos.z;
      const vx=va.x+wa.y*raz-wa.z*ray-(ve.x+we.y*dz-we.z*dy);
      const vy=va.y+wa.z*rax-wa.x*raz-(ve.y+we.z*dx-we.x*dz);
      const vz=va.z+wa.x*ray-wa.y*rax-(ve.z+we.x*dy-we.y*dx);
      pushRaw(x,y,z,nxw,nyw,nzw,depth,vx*nxw+vy*nyw+vz*nzw,null,-1);
    }
    const aR=a.R,com=a.com,vs=a.vs;
    for(let k=0;k<EXT_SAMPLES.length;k+=3){
      const sx=EXT_SAMPLES[k]*h.x,sy=EXT_SAMPLES[k+1]*h.y,sz=EXT_SAMPLES[k+2]*h.z;
      const x=c.x+R[0]*sx+R[1]*sy+R[2]*sz,y=c.y+R[3]*sx+R[4]*sy+R[5]*sz,z=c.z+R[6]*sx+R[7]*sy+R[8]*sz;
      if(x<a.minX||x>a.maxX||y<a.minY||y>a.maxY||z<a.minZ||z>a.maxZ)continue;
      const dx=x-a.pos.x,dy=y-a.pos.y,dz=z-a.pos.z;
      const lx=(aR[0]*dx+aR[3]*dy+aR[6]*dz+com.x)/vs,ly=(aR[1]*dx+aR[4]*dy+aR[7]*dz+com.y)/vs,
        lz=(aR[2]*dx+aR[5]*dy+aR[8]*dz+com.z)/vs;
      if(lx<0||ly<0||lz<0||lx>=a.nx||ly>=a.ny||lz>=a.nz)continue;
      const cx=lx|0,cy=ly|0,cz=lz|0;
      if(!a.vox[(cy*a.nz+cz)*a.nx+cx])continue;
      const ex=x-c.x,ey=y-c.y,ez=z-c.z;
      const vx=(ve.x+we.y*ez-we.z*ey)-(va.x+wa.y*dz-wa.z*dy);
      const vy=(ve.y+we.z*ex-we.x*ez)-(va.y+wa.z*dx-wa.x*dz);
      const vz=(ve.z+we.x*ey-we.y*ex)-(va.z+wa.x*dy-wa.y*dx);
      const lvx=aR[0]*vx+aR[3]*vy+aR[6]*vz,lvy=aR[1]*vx+aR[4]*vy+aR[7]*vz,lvz=aR[2]*vx+aR[5]*vy+aR[8]*vz;
      const depth=escapeFromGrid(a,cx,cy,cz,lx-cx,ly-cy,lz-cz,lvx,lvy,lvz,false);
      if(depth<0)continue;
      const nx=-(aR[0]*escape.nx+aR[1]*escape.ny+aR[2]*escape.nz);
      const ny=-(aR[3]*escape.nx+aR[4]*escape.ny+aR[5]*escape.nz);
      const nz=-(aR[6]*escape.nx+aR[7]*escape.ny+aR[8]*escape.nz);
      pushRaw(x,y,z,nx,ny,nz,depth,-(vx*nx+vy*ny+vz*nz),null,-1);
    }
    if(!rawCount)return;
    const ma=bodyMaterial(a);
    emitManifold(a,null,e,Math.sqrt(ma.friction*Math.max(0.2,e.ud.friction||0.7)),
      Math.max(ma.restitution,e.ud.restitution||0.05));
  }

  /* ---------------------------------------------------------------------
     Sequential impulse solver. Contact normal n pushes body A away from B. */
  function prepareContacts(dt){
    for(let k=0;k<contactCount;k++){
      const c=contacts[k],a=c.a,b=c.b,e=c.ext;
      c.ima=a.sleeping?0:a.invMass;c.ia=a.sleeping?ZERO_INERTIA:a.invIW;
      c.rax=c.px-a.pos.x;c.ray=c.py-a.pos.y;c.raz=c.pz-a.pos.z;
      if(b){
        c.imb=b.sleeping?0:b.invMass;c.ib=b.sleeping?ZERO_INERTIA:b.invIW;
        c.rbx=c.px-b.pos.x;c.rby=c.py-b.pos.y;c.rbz=c.pz-b.pos.z;
        c.vb=b.vel;c.wb=b.angVel;
      }else if(e){
        c.imb=e.invMass;c.ib=e.invIW;
        c.rbx=c.px-e.pos.x;c.rby=c.py-e.pos.y;c.rbz=c.pz-e.pos.z;
        c.vb=e.vel;c.wb=e.angVel;
      }else{c.imb=0;c.ib=ZERO_INERTIA;c.rbx=c.rby=c.rbz=0;c.vb=ZERO_VECTOR;c.wb=ZERO_VECTOR;}
      const nx=c.nx,ny=c.ny,nz=c.nz;
      /* Tangent basis. */
      let t1x,t1y,t1z;
      if(Math.abs(nx)<0.57){t1x=0;t1y=nz;t1z=-ny;}else{t1x=-nz;t1y=0;t1z=nx;}
      const tl=Math.sqrt(t1x*t1x+t1y*t1y+t1z*t1z);t1x/=tl;t1y/=tl;t1z/=tl;
      c.t1x=t1x;c.t1y=t1y;c.t1z=t1z;
      c.t2x=ny*t1z-nz*t1y;c.t2y=nz*t1x-nx*t1z;c.t2z=nx*t1y-ny*t1x;
      c.kn=effectiveMass(c,nx,ny,nz);
      c.kt1=effectiveMass(c,c.t1x,c.t1y,c.t1z);
      c.kt2=effectiveMass(c,c.t2x,c.t2y,c.t2z);
      c.bias=Math.min(MAX_BIAS_SPEED,BAUMGARTE/dt*Math.max(0,c.depth-CONTACT_SLOP));
      c.target=c.vn<-RESTITUTION_SPEED?-c.vn*c.restitution:0;
      /* A small speculative term closes tiny gaps without injecting energy. */
      if(c.depth<0)c.target=Math.max(c.target,c.depth/dt);
      if(c.jn||c.jt1||c.jt2){
        const jx=nx*c.jn+c.t1x*c.jt1+c.t2x*c.jt2,jy=ny*c.jn+c.t1y*c.jt1+c.t2y*c.jt2,
          jz=nz*c.jn+c.t1z*c.jt1+c.t2z*c.jt2;
        applyContactImpulse(c,jx,jy,jz);
      }
    }
  }
  function effectiveMass(c,nx,ny,nz){
    let k=c.ima+c.imb;
    let cx=c.ray*nz-c.raz*ny,cy=c.raz*nx-c.rax*nz,cz=c.rax*ny-c.ray*nx;
    let I=c.ia;
    k+=cx*(I[0]*cx+I[1]*cy+I[2]*cz)+cy*(I[3]*cx+I[4]*cy+I[5]*cz)+cz*(I[6]*cx+I[7]*cy+I[8]*cz);
    if(c.imb>0){
      cx=c.rby*nz-c.rbz*ny;cy=c.rbz*nx-c.rbx*nz;cz=c.rbx*ny-c.rby*nx;I=c.ib;
      k+=cx*(I[0]*cx+I[1]*cy+I[2]*cz)+cy*(I[3]*cx+I[4]*cy+I[5]*cz)+cz*(I[6]*cx+I[7]*cy+I[8]*cz);
    }
    return k>1e-12?1/k:0;
  }
  function applyContactImpulse(c,jx,jy,jz){
    const a=c.a;
    if(c.ima>0){
      a.vel.x+=jx*c.ima;a.vel.y+=jy*c.ima;a.vel.z+=jz*c.ima;
      const tx=c.ray*jz-c.raz*jy,ty=c.raz*jx-c.rax*jz,tz=c.rax*jy-c.ray*jx,I=c.ia;
      a.angVel.x+=I[0]*tx+I[1]*ty+I[2]*tz;a.angVel.y+=I[3]*tx+I[4]*ty+I[5]*tz;a.angVel.z+=I[6]*tx+I[7]*ty+I[8]*tz;
    }
    if(c.imb>0){
      const v=c.vb,w=c.wb;
      v.x-=jx*c.imb;v.y-=jy*c.imb;v.z-=jz*c.imb;
      const tx=c.rby*jz-c.rbz*jy,ty=c.rbz*jx-c.rbx*jz,tz=c.rbx*jy-c.rby*jx,I=c.ib;
      w.x-=I[0]*tx+I[1]*ty+I[2]*tz;w.y-=I[3]*tx+I[4]*ty+I[5]*tz;w.z-=I[6]*tx+I[7]*ty+I[8]*tz;
    }
  }
  function solveContacts(){
    for(let it=0;it<SOLVER_ITERATIONS;it++){
      for(let k=0;k<contactCount;k++){
        const c=contacts[k],a=c.a,va=a.vel,wa=a.angVel,vb=c.vb,wb=c.wb;
        let rvx=va.x+wa.y*c.raz-wa.z*c.ray-(vb.x+wb.y*c.rbz-wb.z*c.rby);
        let rvy=va.y+wa.z*c.rax-wa.x*c.raz-(vb.y+wb.z*c.rbx-wb.x*c.rbz);
        let rvz=va.z+wa.x*c.ray-wa.y*c.rax-(vb.z+wb.x*c.rby-wb.y*c.rbx);
        const vn=rvx*c.nx+rvy*c.ny+rvz*c.nz;
        let dj=(c.target-vn)*c.kn;
        const jn=max(0,c.jn+dj);dj=jn-c.jn;c.jn=jn;
        // With no normal load the friction cone has zero radius. A
        // previous tangential impulse still has to be unwound in full.
        if(jn===0&&dj===0&&c.jt1===0&&c.jt2===0)continue;
        if(dj!==0){
          applyContactImpulse(c,c.nx*dj,c.ny*dj,c.nz*dj);
          rvx=va.x+wa.y*c.raz-wa.z*c.ray-(vb.x+wb.y*c.rbz-wb.z*c.rby);
          rvy=va.y+wa.z*c.rax-wa.x*c.raz-(vb.y+wb.z*c.rbx-wb.x*c.rbz);
          rvz=va.z+wa.x*c.ray-wa.y*c.rax-(vb.z+wb.x*c.rby-wb.y*c.rbx);
        }
        const vt1=rvx*c.t1x+rvy*c.t1y+rvz*c.t1z,vt2=rvx*c.t2x+rvy*c.t2y+rvz*c.t2z;
        let j1=c.jt1-vt1*c.kt1,j2=c.jt2-vt2*c.kt2;
        const limit=c.mu*c.jn,mag=sqrt(j1*j1+j2*j2);
        if(mag>limit&&mag>0){const s=limit/mag;j1*=s;j2*=s;}
        const d1=j1-c.jt1,d2=j2-c.jt2;c.jt1=j1;c.jt2=j2;
        if(d1!==0||d2!==0)applyContactImpulse(c,c.t1x*d1+c.t2x*d2,c.t1y*d1+c.t2y*d2,c.t1z*d1+c.t2z*d2);
      }
    }
  }

  /* Split impulse: overlap is removed with pseudo-velocities that move the
     bodies this step and are then discarded, so position correction can
     never add kinetic energy to a resting pile. */
  function solvePositions(){
    for(let k=0;k<contactCount;k++){
      const c=contacts[k];c.jp=0;
      const a=c.a;if(!a.pv){a.pv=new THREE.Vector3();a.pw=new THREE.Vector3();}
      if(c.b&&!c.b.pv){c.b.pv=new THREE.Vector3();c.b.pw=new THREE.Vector3();}
    }
    for(let it=0;it<4;it++){
      for(let k=0;k<contactCount;k++){
        const c=contacts[k];
        if(c.bias<=0)continue;
        const a=c.a,va=a.pv,wa=a.pw;
        const useB=c.b&&c.imb>0;
        let vn=(va.x+wa.y*c.raz-wa.z*c.ray)*c.nx+(va.y+wa.z*c.rax-wa.x*c.raz)*c.ny+(va.z+wa.x*c.ray-wa.y*c.rax)*c.nz;
        if(useB){
          const vb=c.b.pv,wb=c.b.pw;
          vn-=(vb.x+wb.y*c.rbz-wb.z*c.rby)*c.nx+(vb.y+wb.z*c.rbx-wb.x*c.rbz)*c.ny+(vb.z+wb.x*c.rby-wb.y*c.rbx)*c.nz;
        }
        let dj=(c.bias-vn)*c.kn;
        const jp=max(0,c.jp+dj);dj=jp-c.jp;c.jp=jp;
        if(dj===0)continue;
        const jx=c.nx*dj,jy=c.ny*dj,jz=c.nz*dj;
        if(c.ima>0){
          va.x+=jx*c.ima;va.y+=jy*c.ima;va.z+=jz*c.ima;
          const tx=c.ray*jz-c.raz*jy,ty=c.raz*jx-c.rax*jz,tz=c.rax*jy-c.ray*jx,I=c.ia;
          wa.x+=I[0]*tx+I[1]*ty+I[2]*tz;wa.y+=I[3]*tx+I[4]*ty+I[5]*tz;wa.z+=I[6]*tx+I[7]*ty+I[8]*tz;
        }
        if(useB){
          const vb=c.b.pv,wb=c.b.pw;
          vb.x-=jx*c.imb;vb.y-=jy*c.imb;vb.z-=jz*c.imb;
          const tx=c.rby*jz-c.rbz*jy,ty=c.rbz*jx-c.rbx*jz,tz=c.rbx*jy-c.rby*jx,I=c.ib;
          wb.x-=I[0]*tx+I[1]*ty+I[2]*tz;wb.y-=I[3]*tx+I[4]*ty+I[5]*tz;wb.z-=I[6]*tx+I[7]*ty+I[8]*tz;
        }
      }
    }
  }

  /* ---------------------------------------------------------------------
     Simulation step. */
  let physicsStamp=0,physicsAccumulator=0;
  const broadList=[];
  const impacts=[];
  function wakeBody(b){
    if(!b||b.isStatic||b.removed)return;
    b.sleeping=false;b.sleepTime=0;
  }
  function wakeRegion(minX,minY,minZ,maxX,maxY,maxZ,except){
    for(const b of dynamicBodies){
      if(b===except||b.removed||!b.sleeping)continue;
      if(maxX<b.minX-WAKE_MARGIN||minX>b.maxX+WAKE_MARGIN||maxY<b.minY-WAKE_MARGIN||
         minY>b.maxY+WAKE_MARGIN||maxZ<b.minZ-WAKE_MARGIN||minZ>b.maxZ+WAKE_MARGIN)continue;
      wakeBody(b);
    }
  }
  // Detect contacts against projected velocities. Sleep transitions,
  // support lists and impulses only become live on the fixed step.
  function projectMotion(b,dt){
    const m=b.motion||(b.motion={
      pos:new THREE.Vector3(),q:new THREE.Quaternion(),
      initialV:new THREE.Vector3(),initialW:new THREE.Vector3(),
      vel:new THREE.Vector3(),angVel:new THREE.Vector3(),supports:[]
    });
    m.pos.copy(b.pos);m.q.copy(b.q);
    m.initialV.copy(b.vel);m.initialW.copy(b.angVel);
    m.stamp=b.transformStamp;m.cells=b.activeN;m.quiet=b.quiet;
    m.asleep=m.sleeping=b.sleeping;m.supports.length=0;
    m.vel.copy(b.vel);m.angVel.copy(b.angVel);
    if(!b.sleeping){
      m.vel.y-=GRAVITY*dt;
      m.vel.multiplyScalar(Math.exp(-0.015*dt));m.angVel.multiplyScalar(Math.exp(-0.12*dt));
      clampBodySpeed(m,MAX_LINEAR_SPEED,MAX_ANGULAR_SPEED);
    }
  }
  function commitMotion(b,dt){
    const m=b.motion;
    if(!m.asleep){
      const pre=b.preVel||(b.preVel=new THREE.Vector3());
      pre.copy(b.vel);pre.y-=GRAVITY*dt;
      b.vel.copy(m.vel);b.angVel.copy(m.angVel);b.contactCount=0;
    }else if(!m.sleeping)wakeBody(b);
    if(m.supports.length){
      const previous=b.supportList;
      b.supportList=m.supports;b.supportStamp=physicsStamp;
      m.supports=previous||[];
    }
  }
  const sweepLead=new Int32Array(24),sweepScore=new Float64Array(24),sweepCandidates=[];
  function integratePositions(b,dt){
    b.prevPos.copy(b.pos);b.prevQ.copy(b.q);
    const pv=b.pv,pw=b.pw;
    const mx=(b.vel.x+(pv?pv.x:0))*dt,my=(b.vel.y+(pv?pv.y:0))*dt,mz=(b.vel.z+(pv?pv.z:0))*dt;
    if(pv){pv.set(0,0,0);}
    b.pos.x+=mx;b.pos.y+=my;b.pos.z+=mz;
    const w=b.angVel,q=b.q;
    const wx=w.x+(pw?pw.x:0),wy=w.y+(pw?pw.y:0),wz=w.z+(pw?pw.z:0);
    if(pw)pw.set(0,0,0);
    const hx=wx*dt*0.5,hy=wy*dt*0.5,hz=wz*dt*0.5;
    const qx=q.x,qy=q.y,qz=q.z,qw=q.w;
    q.x=qx+hx*qw+hy*qz-hz*qy;q.y=qy+hy*qw+hz*qx-hx*qz;
    q.z=qz+hz*qw+hx*qy-hy*qx;q.w=qw-hx*qx-hy*qy-hz*qz;
    q.normalize();
    refreshBodyTransform(b);refreshBodyBounds(b);
    b.transformStamp=++transformStamp;
    /* Fast bodies sweep their leading corners against the static world. */
    const travel=sqrt(mx*mx+my*my+mz*mz);
    if(travel>0.09&&b.pointCount){
      // One conservative rejection for the entire swept body before
      // selecting or tracing any corners in open air.
      staticBodiesOverlapping(b.minX-max(0,mx),b.minY-max(0,my),b.minZ-max(0,mz),
        b.maxX-min(0,mx),b.maxY-min(0,my),b.maxZ-min(0,mz),sweepCandidates);
      if(!sweepCandidates.length)return;
      const inv=1/travel,dx=mx*inv,dy=my*inv,dz=mz*inv;
      const W=bodyWorldPoints(b),n=b.pointCount;
      let lead=0,worst=0;
      for(let k=0;k<n;k++){
        const s=(W[k*3]-b.pos.x)*dx+(W[k*3+1]-b.pos.y)*dy+(W[k*3+2]-b.pos.z)*dz;
        if(lead<24){
          if(s<sweepScore[worst])worst=lead;
          sweepLead[lead]=k;sweepScore[lead++]=s;continue;
        }
        if(s<=sweepScore[worst])continue;
        sweepLead[worst]=k;sweepScore[worst]=s;
        worst=0;
        for(let m=1;m<24;m++)if(sweepScore[m]<sweepScore[worst])worst=m;
      }
      let tMin=1,hitN=null,segmentHitBody=null;
      const hits=b.sweptPoints||(b.sweptPoints=[]);hits.length=0;
      for(let m=0;m<lead;m++){
        const k=sweepLead[m],x=W[k*3],y=W[k*3+1],z=W[k*3+2];
        if(!staticSegmentHit(x-mx,y-my,z-mz,x,y,z))continue;
        const t=segmentHit.t;
        hits.push(x-mx*(1-t),y-my*(1-t),z-mz*(1-t),t,segmentHit.index,segmentHit.body);
        if(t<tMin){
          tMin=t;segmentHitBody=segmentHit.body;hitN=hitN||[0,0,0];hitN[0]=segmentHit.nx;hitN[1]=segmentHit.ny;hitN[2]=segmentHit.nz;
        }
      }
      if(hitN&&tMin<1){
        const back=(1-tMin)*0.98;
        b.pos.x-=mx*back;b.pos.y-=my*back;b.pos.z-=mz*back;
        const vn=b.vel.x*hitN[0]+b.vel.y*hitN[1]+b.vel.z*hitN[2];
        if(vn<0){
          b.sweptImpact=-vn;b.sweptBody=segmentHitBody;b.sweptNormal=hitN.slice();
          b.vel.x-=hitN[0]*vn*1.05;b.vel.y-=hitN[1]*vn*1.05;b.vel.z-=hitN[2]*vn*1.05;
        }
        refreshBodyBounds(b);b.transformStamp=++transformStamp;
      }
    }
  }
  function detectVoxelContacts(dt){
    contactCount=0;broadList.length=0;
    for(const b of dynamicBodies){
      if(b.removed)continue;
      projectMotion(b,dt);b.motion.order=broadList.length;broadList.push(b);
      if(!b.sleeping)generateStaticContacts(b);
    }
    const firstPair=contactCount;
    /* Broadphase over all bodies sorted by min X. */
    broadList.sort((p,q)=>p.minX-q.minX);
    for(let i=0;i<broadList.length;i++){
      const a=broadList[i];
      for(let j=i+1;j<broadList.length;j++){
        const b=broadList[j];
        if(b.minX>a.maxX+0.02)break;
        if(a.motion.sleeping&&b.motion.sleeping)continue;
        if(a.maxY<b.minY-0.02||a.minY>b.maxY+0.02||a.maxZ<b.minZ-0.02||a.minZ>b.maxZ+0.02)continue;
        // A moving hollow shell can overlap hundreds of unrelated sleepers.
        // Wake only on a voxel contact, before computing effective masses.
        const before=contactCount;
        if(a.motion.sleeping)generatePairContacts(b,a);
        else generatePairContacts(a,b);
        if(contactCount>before){
          if(a.motion.sleeping&&!b.quiet)a.motion.sleeping=false;
          else if(b.motion.sleeping&&!a.quiet)b.motion.sleeping=false;
        }
      }
    }
    return firstPair;
  }
  // The interpolation frame can do the expensive voxel pair search.
  // Double-buffer the contact lists so stats and callers continue to see
  // the last completed step. All external contacts are still built live.
  let pendingContacts=[],pendingCount=0,pendingRevision=0,pendingStructures=0,pendingFirstPair=0;
  function stageContacts(){
    const live=contacts,liveCount=contactCount;
    contacts=pendingContacts;
    try{
      pendingFirstPair=detectVoxelContacts(PHYSICS_STEP);
      pendingCount=contactCount;
      pendingRevision=topologyRevision;pendingStructures=structures.length;
    }finally{
      contacts=live;contactCount=liveCount;
    }
  }
  function contactsCurrent(){
    return pendingRevision===topologyRevision&&pendingStructures===structures.length&&motionsCurrent();
  }
  function motionsCurrent(){
    if(broadList.length!==dynamicBodies.length)return false;
    for(let i=0;i<dynamicBodies.length;i++){
      const b=dynamicBodies[i],m=b.motion;
      if(!m||m.order!==i||b.removed||m.stamp!==b.transformStamp||m.cells!==b.activeN||
         m.asleep!==b.sleeping||m.quiet!==b.quiet||!m.pos.equals(b.pos)||!m.q.equals(b.q)||
         !m.initialV.equals(b.vel)||!m.initialW.equals(b.angVel))return false;
    }
    return true;
  }
  // A shot into a wall can change static supports between projection
  // and solve. Static samples don't change projected motion. If every
  // moving body still matches, the ordered body pairs and wake decisions
  // are still exact. Swap their pooled records behind the new supports.
  function refreshStaticContacts(){
    contactCount=0;
    for(const b of dynamicBodies){
      b.motion.supports.length=0;
      if(!b.sleeping)generateStaticContacts(b);
    }
    for(let i=pendingFirstPair;i<pendingCount;i++){
      const spare=allocContact();
      contacts[contactCount-1]=pendingContacts[i];
      pendingContacts[i]=spare;
    }
  }
  function physicsStep(dt){
    physicsStamp++;
    for(const b of dynamicBodies){
      if(b.removed)continue;
      if(b.massDirty)computeMassProperties(b);
      if(b.pointsDirty)buildBodyPoints(b);
    }
    if(pendingRevision&&contactsCurrent()){
      const previous=contacts;
      contacts=pendingContacts;pendingContacts=previous;contactCount=pendingCount;
    }else if(pendingRevision&&pendingRevision!==topologyRevision&&motionsCurrent()){
      refreshStaticContacts();
    }else detectVoxelContacts(dt);
    pendingRevision=0;
    for(const b of broadList)commitMotion(b,dt);
    /* External bodies (vehicles, legacy fragments) that can touch voxels. */
    const externals=[];
    const ext=getExternalDynamicBodies()||[];
    for(let i=0;i<ext.length;i++){
      const ad=externalAdapter(ext[i],false);
      if(ad&&ad.invMass>0)externals.push(ad);
    }
    const settled=getExternalSettledBodies()||[];
    for(let i=0;i<settled.length;i++){
      const ad=externalAdapter(settled[i],true);
      if(ad)externals.push(ad);
    }
    for(const e of externals){
      for(const a of broadList){
        if(a.removed)continue;
        if(a.maxX<e.minX||a.minX>e.maxX||a.maxY<e.minY||a.minY>e.maxY||a.maxZ<e.minZ||a.minZ>e.maxZ)continue;
        if(a.sleeping){
          if(e.invMass<=0)continue;
          const speed=e.vel.length()+e.angVel.length();
          if(speed<0.3)continue;
        }
        const before=contactCount;
        generateExternalContacts(a,e);
        if(contactCount===before)continue;
        if(a.sleeping)wakeBody(a);
        if(e.invMass>0){e.ud.sleeping=false;if(e.ud.restFrames!==undefined)e.ud.restFrames=0;}
      }
    }
    prepareContacts(dt);
    solveContacts();
    solvePositions();
    for(let k=0;k<contactCount;k++){
      const c=contacts[k];
      c.a.contactCount++;
      if(c.b)c.b.contactCount++;
    }
    collectImpacts();
    crushSupports(dt);
    storeWarm();
    for(const b of dynamicBodies){
      if(b.removed||b.sleeping)continue;
      integratePositions(b,dt);
      updateSleep(b,dt);
      b.age+=dt;
      if(b.impactCooldown>0)b.impactCooldown-=dt;
      if(b.fractureCooldown>0)b.fractureCooldown-=dt;
      if(b.minY<groundY-50)removeDynamicBody(b,false);
    }
    applyImpacts();
  }
  function updateSleep(b,dt){
    const v2=b.vel.lengthSq(),w2=b.angVel.lengthSq();
    b.quiet=v2<SLEEP_LINEAR*SLEEP_LINEAR*4&&w2<SLEEP_ANGULAR*SLEEP_ANGULAR*4;
    if(b.contactCount>0&&v2<SLEEP_LINEAR*SLEEP_LINEAR&&w2<SLEEP_ANGULAR*SLEEP_ANGULAR){
      b.sleepTime+=dt;
      if(b.sleepTime>=SLEEP_TIME){
        b.sleeping=true;b.vel.set(0,0,0);b.angVel.set(0,0,0);
        b.prevPos.copy(b.pos);b.prevQ.copy(b.q);
        if(b.mass>200)queueSupportingIntegrity(b,0.2);
      }
    }else b.sleepTime=0;
  }

  /* Impact damage. Fresh contacts closing faster than IMPACT_SPEED between a
     body and its target carry the pair's kinetic energy 0.5*mu*vn^2 (mu: the
     body mass against the static world, the reduced mass between bodies).
     That energy is shared across up to four points of the contact patch,
     each carving both sides with a radius and power that grow with the cube
     root of its share, so a heavy section smashes through a timber floor. */
  const impactGroups=new Map();
  function collectImpacts(){
    impacts.length=0;impactGroups.clear();
    for(let k=0;k<contactCount;k++){
      const c=contacts[k];
      /* Resting contacts close at ~0 m/s; any contact driven in faster than
         IMPACT_SPEED is a strike, fresh or persistent (rate-limited per body
         below, unless it is far harder than the strike that set the limit). */
      if(c.vn>-IMPACT_SPEED)continue;
      const target=c.b||c.sb||null,key=c.a.id*65536+(target?target.id:0);
      let g=impactGroups.get(key);
      if(!g){
        const mu=c.b&&!c.b.sleeping?c.a.mass*c.b.mass/(c.a.mass+c.b.mass):c.a.mass;
        g={a:c.a,b:c.b,sb:c.sb,mu,vn:c.vn,points:[],energy:0,nx:c.nx,ny:c.ny,nz:c.nz};
        impactGroups.set(key,g);
      }
      if(c.vn<g.vn){g.vn=c.vn;g.nx=c.nx;g.ny=c.ny;g.nz=c.nz;}
      if(g.points.length<16)g.points.push(c.px,c.py,c.pz,c.vn);
      if(!g.si||g.si.length<4)(g.si||(g.si=[])).push(c.si);
    }
    for(const g of impactGroups.values()){
      g.energy=0.5*g.mu*g.vn*g.vn;
      if(g.energy>=1500&&!impactSuppressed(g.a,g.energy))impacts.push(g);
    }
    for(const b of dynamicBodies){
      if(b.sweptImpact&&b.sweptImpact>IMPACT_SPEED&&b.sweptBody&&
        !impactSuppressed(b,0.5*b.mass*b.sweptImpact*b.sweptImpact)){
        /* Leading corners that struck the target during the swept step. */
        const points=[],si=[],h=b.sweptPoints||[];
        for(let k=0;k<h.length;k+=6){
          if(h[k+5]!==b.sweptBody)continue;
          points.push(h[k],h[k+1],h[k+2],-b.sweptImpact);si.push(h[k+4]);
          if(points.length>=64)break;
        }
        if(points.length)impacts.push({a:b,b:null,sb:b.sweptBody,swept:true,mu:b.mass,vn:-b.sweptImpact,
          energy:0.5*b.mass*b.sweptImpact*b.sweptImpact,points,si,nx:b.sweptNormal?b.sweptNormal[0]:0,
          ny:b.sweptNormal?b.sweptNormal[1]:1,nz:b.sweptNormal?b.sweptNormal[2]:0});
      }
      b.sweptImpact=0;
    }
    impacts.sort((p,q)=>q.energy-p.energy);
    if(impacts.length>MAX_IMPACTS_PER_STEP)impacts.length=MAX_IMPACTS_PER_STEP;
  }
  /* A grazing chip against debris must not mask the floor it lands on a few
     frames later: during the cooldown only a much harder strike counts. */
  function impactSuppressed(b,energy){
    return b.impactCooldown>0&&energy<b.impactEnergy*4;
  }
  const impactPoint=new THREE.Vector3();
  /* Spread points: the deepest-closing point, then farthest-point picks. */
  function impactPatch(points,limit){
    const n=points.length/4;
    if(n<=limit)return Array.from({length:n},(_,i)=>i);
    let first=0;for(let i=1;i<n;i++)if(points[i*4+3]<points[first*4+3])first=i;
    const picked=[first];
    while(picked.length<limit){
      let best=-1,bestD=-1;
      for(let i=0;i<n;i++){
        if(picked.indexOf(i)>=0)continue;
        let d=Infinity;
        for(const j of picked){
          const dx=points[i*4]-points[j*4],dy=points[i*4+1]-points[j*4+1],dz=points[i*4+2]-points[j*4+2];
          d=Math.min(d,dx*dx+dy*dy+dz*dz);
        }
        if(d>bestD){bestD=d;best=i;}
      }
      picked.push(best);
    }
    return picked;
  }
  /* Energy to pulverise one voxel: work density 2 MJ*h^2 per cubic metre. */
  function voxelWork(kind,vs){return max(60,2e6*kindHardness[kind]*kindHardness[kind]*vs*vs*vs);}
  function impactCarve(target,point,share,power,vs,kind,o){
    const reach=materialReach(kind,power);
    if(reach<=0)return;
    /* Thin floors and walls: the removable count spreads over an area. */
    const count=share/voxelWork(kind,vs);
    if(count<0.6)return;
    const r=clamp(vs*Math.sqrt(count/Math.PI)+vs*0.3,0,count>2000?3.2:1.8);
    carveSphere(point,r/Math.max(0.25,reach),Object.assign({power,only:target},o),true);
  }
  function applyImpacts(){
    if(!impacts.length)return;
    const done=new Set();
    for(const im of impacts){
      if(im.a.removed||done.has(im.a))continue;
      done.add(im.a);
      im.a.impactCooldown=0.15;im.a.impactEnergy=im.energy;
      const target=im.b||im.sb;
      const patch=impactPatch(im.points,4);
      const share=im.energy/patch.length;
      const power=clamp(Math.cbrt(im.energy/1000)/6,0.05,1.35);
      const own=bodyMaterial(im.a).kind;
      for(let n=0;n<patch.length;n++){
        const p=patch[n];
        impactPoint.set(im.points[p*4],im.points[p*4+1],im.points[p*4+2]);
        if(target&&!target.removed){
          const si=im.si&&im.si.length?im.si[Math.min(p,im.si.length-1)]:-1;
          const kind=target.isStatic&&si>=0&&target.vox[si]?palKind[target.vox[si]]:bodyMaterial(target).kind;
          impactCarve(target,impactPoint,share,power,target.vs,kind,
            {debrisBudget:12,debrisSpeed:Math.min(8,-im.vn*0.4),chip:0.5,dust:2});
        }
        /* The striking body cracks too, absorbing a smaller share. */
        if(!im.a.removed)impactCarve(im.a,impactPoint,share*0.35,power*0.85,im.a.vs,own,
          {debrisBudget:8,debrisSpeed:Math.min(6,-im.vn*0.3),chip:0.4,dust:1});
      }
      // One impact patch is simultaneous. Recompute connectivity, mass and
      // colliders once, after all contact points have cut their craters.
      processEdits(null);
      if(target&&target.integrity)queueIntegrity(target,0.05);
      impactPoint.set(im.points[0],im.points[1],im.points[2]);
      if(im.a.explosive&&im.energy>4000)armExplosive(im.a,0.02);
      if(target&&target.explosive&&im.energy>8000)armExplosive(target,0.05);
      /* Pancaking: a massive section's own contact-side layers crush, and
         it keeps falling into the space they occupied. */
      if(!im.a.removed&&im.energy>1.5e6&&im.a.activeN>300)crushBody(im.a,im,im.nx,im.ny,im.nz,im.b?0.5:1);
      if(im.b&&!im.b.removed&&im.energy>1.5e6&&im.b.activeN>300)crushBody(im.b,im,-im.nx,-im.ny,-im.nz,0.5);
      if(!im.a.removed)fractureBody(im.a,impactPoint,im.energy);
      if(im.b&&!im.b.removed)fractureBody(im.b,impactPoint,im.energy*0.6);
      if(im.energy>2.5e5)emitCollapseDust(impactPoint,Math.cbrt(im.energy/1000)*0.6,dustDefault);
      const total=Math.cbrt(im.energy/1000);
      if(total>1.2){
        const dustSize=Math.min(3.5,0.5+total*0.35);
        impactPoint.set(im.points[0],im.points[1],im.points[2]);
        for(let n=0;n<Math.min(6,1+total|0);n++)
          emitDust(impactPoint.x+(rand()-0.5)*dustSize,impactPoint.y+0.1,impactPoint.z+(rand()-0.5)*dustSize,
            dustSize,dustDefault,0.45);
      }
      impactListeners(im);
    }
  }
  function impactListeners(im){
    if(options.onImpact)options.onImpact(im.energy,impactPoint);
  }

  /* ---------------------------------------------------------------------
     Authoring. registerBuilding accepts the original configuration
     (shell/solid/occupancy/colorAt/materialKind/cellType/strength) and a
     materialAt(lx,ly,lz,x,y,z,nx,ny,nz) callback returning a palette index,
     a {kind,color} pair or nothing. Voxels are cubes of config.voxelSize;
     the grid is centred on x/z and its bottom sits at the authored bottom. */
  function legacyKind(materialKind,cellType){
    if(materialKind==='glass')return KIND.GLASS;
    if(materialKind==='wood')return KIND.WOOD;
    if(cellType===4)return KIND.GLASS;
    if(cellType===2)return KIND.CONCRETE;
    if(cellType===3)return materialKind==='masonry'?KIND.CONCRETE:kindFromName(materialKind,KIND.WOOD);
    return kindFromName(materialKind,KIND.BRICK);
  }
  function shade(color,f){
    tmpColor.copy(color);tmpColor.r*=f;tmpColor.g*=f;tmpColor.b*=f;return tmpColor;
  }
  function registerBuilding(config){
    const vs=Math.max(0.04,config.voxelSize||0.25);
    const width=Math.max(vs,config.width),height=Math.max(vs,config.height),depth=Math.max(vs,config.depth);
    const nx=Math.max(1,Math.round(width/vs)),ny=Math.max(1,Math.round(height/vs)),nz=Math.max(1,Math.round(depth/vs));
    const st=createBody(nx,ny,nz,vs,true);
    st.dObj=config.dObj||null;
    st.materialKind=config.materialKind||'masonry';
    st.shape=config.shape==='solid'?'solid':(config.occupancy||config.materialAt?'mask':'shell');
    st.anchorBase=config.anchorBase!==false;
    st.simulateLoads=config.simulateLoads!==false;
    st.bondScale=config.strength!==undefined?clamp(config.strength/380,0.2,4):1;
    if(config.explosive)st.explosive=Object.assign({radius:2.6,power:1.05,impulse:1.1,fire:0.6},config.explosive,{triggered:false});
    const bottom=config.y===undefined?groundY:config.y-config.height*0.5;
    st.origin.set(config.x-nx*vs*0.5,bottom,config.z-nz*vs*0.5);
    st.baseColor=new THREE.Color(config.color===undefined?0x999999:config.color);
    const baseKind=legacyKind(st.materialKind,config.cellType);
    const basePal=paletteFromColor(baseKind,st.baseColor);
    const vox=st.vox;
    const occupancy=typeof config.occupancy==='function'?config.occupancy:null;
    const materialAt=typeof config.materialAt==='function'?config.materialAt:null;
    const colorAt=typeof config.colorAt==='function'?config.colorAt:null;
    const halfW=nx*vs*0.5,halfH=ny*vs*0.5,halfD=nz*vs*0.5;
    let count=0;
    const shell=st.shape==='shell'?shellGenerator(st,baseKind,nx,ny,nz,vs):null;
    for(let y=0;y<ny;y++)for(let z=0;z<nz;z++)for(let x=0;x<nx;x++){
      const lx=-halfW+(x+0.5)*vs,ly=-halfH+(y+0.5)*vs,lz=-halfD+(z+0.5)*vs;
      let pal=0;
      if(materialAt){
        const m=materialAt(lx,ly,lz,x,y,z,nx,ny,nz);
        if(!m)continue;
        pal=typeof m==='number'?m:paletteFromColor(kindFromName(m.kind,baseKind),m.color===undefined?st.baseColor:m.color);
      }else if(occupancy){
        if(!occupancy(lx,ly,lz,x,y,z,nx,ny,nz))continue;
        pal=basePal;
        if(colorAt){
          const c=colorAt(lx,ly,lz,x,y,z);
          if(c!==undefined&&c!==null)pal=paletteFromColor(baseKind,c);
        }
      }else if(shell){
        pal=shell(x,y,z);if(!pal)continue;
      }else pal=basePal;
      vox[(y*nz+z)*nx+x]=pal;count++;
    }
    st.activeN=count;
    computeMassProperties(st);
    st.avgVoxelMass=count?st.mass/count:0;
    if(st.simulateLoads)initIntegrity(st);
    finalizeStaticBody(st);
    st.mesh.userData.parent=st.dObj;
    if(!st.anchorBase)dependentQueue.add(st),st.pendingSeeds=bottomSeeds(st);
    /* Structures stacked later add weight: re-design everything below. */
    if(st.integrity)designIntegrity(st);
    redesignSupports(st,0);
    /* Loose props start as resting rigid bodies rather than static fields. */
    if(config.dynamic&&st.activeN){
      st.propRelease=true;
      const cells=[];for(let i=0;i<st.count;i++)if(st.vox[i])cells.push(i);
      const body=releaseIsland(st,cells,null);
      if(body){body.prop=true;dependentQueue.delete(st);}
      processEdits(null);
      return body||st;
    }
    return st;
  }
  function bottomSeeds(st){
    const seeds=[];
    for(let i=0;i<st.layer;i++)if(st.vox[i])seeds.push(i);
    if(!seeds.length)for(let i=0;i<st.count;i++)if(st.vox[i]){seeds.push(i);break;}
    return seeds;
  }
  /* Generic procedural shell: perimeter walls with window bands, concrete
     floor slabs, a roof and, for large footprints, a reinforced core. */
  function shellGenerator(st,baseKind,nx,ny,nz,vs){
    const base=st.baseColor;
    const glassBuilding=baseKind===KIND.GLASS;
    const wallKind=glassBuilding?KIND.GLASS:baseKind;
    const floorStep=Math.max(4,Math.round(3/vs));
    const large=nx*vs>=14&&nz*vs>=12;
    const wallPal=paletteFromColor(wallKind,base);
    const trimPal=paletteFromColor(glassBuilding?KIND.METAL:KIND.CONCRETE,shade(base,glassBuilding?0.55:0.78));
    const slabPal=paletteFromColor(KIND.CONCRETE,tmpColor.setRGB(0.62,0.61,0.58));
    const glassPal=paletteFromColor(KIND.GLASS,tmpColor.setRGB(0.55,0.78,0.88));
    const corePal=paletteFromColor(KIND.HEAVY,tmpColor.setRGB(0.5,0.5,0.52));
    const columnPal=paletteFromColor(KIND.CONCRETE,shade(base,0.7));
    const cx=nx*0.5,cz=nz*0.5;
    const coreHalf=large?Math.max(2,Math.round(1.6/vs)):0;
    const bay=Math.max(3,Math.round((large?2.6:1.6)/vs));
    const windowW=Math.max(1,Math.round(bay*0.6));
    return(x,y,z)=>{
      const wall=x===0||x===nx-1||z===0||z===nz-1;
      const slab=y===ny-1||(y>0&&y%floorStep===0)||(y===0&&large);
      const core=large&&Math.abs(x+0.5-cx)<=coreHalf&&Math.abs(z+0.5-cz)<=coreHalf&&
        (Math.abs(x+0.5-cx)>coreHalf-1||Math.abs(z+0.5-cz)>coreHalf-1);
      if(slab)return wall?trimPal:slabPal;
      if(core)return corePal;
      if(!wall){
        /* Interior columns on a grid of bays for large plans. */
        if(large&&(x%(bay*2)===bay)&&(z%(bay*2)===bay))return columnPal;
        return 0;
      }
      const corner=(x===0||x===nx-1)&&(z===0||z===nz-1);
      if(corner)return trimPal;
      const along=(z===0||z===nz-1)?x:z;
      const band=y%floorStep;
      const sill=Math.max(1,Math.round(0.9/vs)),head=Math.min(floorStep-1,sill+Math.max(2,Math.round(1.5/vs)));
      const inBay=along%bay;
      const isWindow=y>=1&&band>=sill&&band<head&&inBay>=Math.floor((bay-windowW)/2)&&
        inBay<Math.floor((bay-windowW)/2)+windowW;
      if(glassBuilding)return inBay===0||band===0?trimPal:glassPal;
      return isWindow?glassPal:wallPal;
    };
  }

  /* ---------------------------------------------------------------------
     Character interaction with moving rubble. The player is a vertical
     capsule; a few spheres along it are pushed out horizontally from the
     nearest voxel of every nearby dynamic body. Standing on rubble uses the
     body's raycast proxy through the regular ground probe. */
  const PUSH_HEIGHTS=[0.45,0.95,1.4];
  function pushPlayer(position,radius){
    let pushed=false;
    const r=radius||0.3;
    for(const b of dynamicBodies){
      if(b.removed||!b.activeN)continue;
      if(position.x+r<b.minX||position.x-r>b.maxX||position.z+r<b.minZ||position.z-r>b.maxZ||
         position.y+1.7<b.minY||position.y>b.maxY)continue;
      for(const h of PUSH_HEIGHTS){
        if(pushSphereFromBody(b,position,h,r))pushed=true;
      }
    }
    return pushed;
  }
  const pushLocal=new THREE.Vector3();
  function pushSphereFromBody(b,position,h,r){
    bodyLocalPoint(b,position.x,position.y+h,position.z,pushLocal);
    const vs=b.vs,lx=pushLocal.x,ly=pushLocal.y,lz=pushLocal.z;
    const x0=Math.max(0,Math.floor((lx-r)/vs)),x1=Math.min(b.nx-1,Math.floor((lx+r)/vs));
    const y0=Math.max(0,Math.floor((ly-r)/vs)),y1=Math.min(b.ny-1,Math.floor((ly+r)/vs));
    const z0=Math.max(0,Math.floor((lz-r)/vs)),z1=Math.min(b.nz-1,Math.floor((lz+r)/vs));
    if(x0>x1||y0>y1||z0>z1)return false;
    let best=r,bx=0,by=0,bz=0,inside=false;
    for(let y=y0;y<=y1;y++)for(let z=z0;z<=z1;z++)for(let x=x0;x<=x1;x++){
      if(!b.vox[(y*b.nz+z)*b.nx+x])continue;
      const qx=clamp(lx,x*vs,(x+1)*vs),qy=clamp(ly,y*vs,(y+1)*vs),qz=clamp(lz,z*vs,(z+1)*vs);
      const dx=lx-qx,dy=ly-qy,dz=lz-qz,d=Math.sqrt(dx*dx+dy*dy+dz*dz);
      if(d<1e-6){inside=true;continue;}
      if(d<best){best=d;bx=dx/d;by=dy/d;bz=dz/d;}
    }
    if(best>=r&&!inside)return false;
    if(options.onCharacterHit&&b.mass>30){
      /* A moving body striking a character: speed of the body at that point. */
      const vx=b.vel.x+b.angVel.y*(position.z-b.pos.z)-b.angVel.z*(position.y+h-b.pos.y);
      const vy=b.vel.y+b.angVel.z*(position.x-b.pos.x)-b.angVel.x*(position.z-b.pos.z);
      const vz=b.vel.z+b.angVel.x*(position.y+h-b.pos.y)-b.angVel.y*(position.x-b.pos.x);
      const speed=Math.sqrt(vx*vx+vy*vy+vz*vz);
      if(speed>4.5&&(b.lastCrushAt===undefined||physicsStamp-b.lastCrushAt>18)){
        b.lastCrushAt=physicsStamp;
        options.onCharacterHit(position,speed,b.mass);
      }
    }
    let wx,wy,wz,amount;
    const R=b.R;
    if(best<r){
      wx=R[0]*bx+R[1]*by+R[2]*bz;wy=R[3]*bx+R[4]*by+R[5]*bz;wz=R[6]*bx+R[7]*by+R[8]*bz;
      amount=r-best;
    }else{
      /* Centre inside a voxel: push away from the body centre. */
      wx=position.x-b.pos.x;wy=0;wz=position.z-b.pos.z;
      const l=Math.hypot(wx,wz)||1;wx/=l;wz/=l;amount=r*0.5;
    }
    const horizontal=Math.hypot(wx,wz);
    if(horizontal<0.35)return false;
    position.x+=wx/horizontal*amount;position.z+=wz/horizontal*amount;
    return true;
  }
  function surfaceAlive(st,point,radius){
    if(!st||!st.activeN)return false;
    let alive=false;
    const r=radius||0.9;
    forVoxelsInSphere(st,point,r,()=>{alive=true;});
    return alive;
  }
  function emitDebris(position,velocity,size,color){
    const c=color||tmpColor.setRGB(0.65,0.65,0.65);
    spawnDebrisParticle(position.x,position.y,position.z,velocity.x,velocity.y,velocity.z,
      Math.max(0.03,size*0.6),c.r,c.g,c.b);
    destroyedPending++;
  }
  function shatterBodyToDebris(b,speed){
    let budget=Math.min(400,b.activeN);
    const step=Math.max(1,Math.floor(b.activeN/budget));
    let n=0;
    for(let i=0;i<b.vox.length&&budget>0;i++){
      if(!b.vox[i])continue;
      if(n++%step)continue;
      voxelWorldCenter(b,i,tmpA);pointVelocity(b,tmpA,tmpB);
      if(speed){tmpB.x+=(rand()-0.5)*speed;tmpB.y+=rand()*speed;tmpB.z+=(rand()-0.5)*speed;}
      spawnVoxelDebris(b,i,tmpA,tmpB,1.6,1);budget--;
    }
  }

  /* ---------------------------------------------------------------------
     Frame orchestration. */
  function fixedStep(dt){
    physicsStep(dt);
    processEdits(null);
    processDependentStructures();
    stepDebris(dt);
    stepFires(dt);
    processIntegrity(dt);
    processDetonations(dt);
  }
  function flushDestroyed(){if(destroyedPending){onDestroyed(destroyedPending);destroyedPending=0;}}
  function update(dt,deferVisuals=false){
    if(!Number.isFinite(dt)||dt<=0)return;
    const elapsed=Math.min(dt,PHYSICS_STEP*MAX_PHYSICS_STEPS);
    physicsAccumulator+=elapsed;
    let steps=0;
    while(physicsAccumulator+1e-9>=PHYSICS_STEP&&steps<MAX_PHYSICS_STEPS){
      fixedStep(PHYSICS_STEP);
      physicsAccumulator=Math.max(0,physicsAccumulator-PHYSICS_STEP);
      steps++;
    }
    if(steps>=MAX_PHYSICS_STEPS&&physicsAccumulator>=PHYSICS_STEP)physicsAccumulator=0;
    stepSprites(smokePool,elapsed);stepSprites(glowPool,elapsed);
    stepLights(elapsed);stepScorch(elapsed);
    if(!deferVisuals)syncVisuals();
    flushDestroyed();
  }
  const MESH_SLOTS=32,MESH_MS=3,MESH_DEADLINE_MS=4.4;
  let visualPhysicsStamp=-1,remeshCarry=0,meshDeferred=false;
  function syncVisuals(frameStart){
    // At 120 Hz, interpolation frames have no rigid solve. Prepare the
    // exact next contact samples there, when there is time. Any further
    // damage invalidates them and physicsStep still builds missing sets.
    const betweenSteps=visualPhysicsStamp===physicsStamp&&physicsAccumulator>0;
    visualPhysicsStamp=physicsStamp;
    const alpha=clamp(physicsAccumulator/PHYSICS_STEP,0,1);
    for(const b of dynamicBodies){
      if(b.removed)continue;
      const m=b.mesh;
      if(b.sleeping||alpha>=1){m.position.copy(b.pos);m.quaternion.copy(b.q);}
      else{
        m.position.lerpVectors(b.prevPos,b.pos,alpha);
        m.quaternion.copy(b.prevQ).slerp(b.q,alpha);
      }
      const ud=m.userData;
      ud.minX=b.minX;ud.maxX=b.maxX;ud.minZ=b.minZ;ud.maxZ=b.maxZ;
      ud.sleeping=b.sleeping;
    }
    // Reserve time for effects, glass, shadows and draw submission. If
    // less than a millisecond remains, avoid unpacking a batch and
    // uploading the whole window grid twice for a single cut. Keep all
    // dirty chunks queued and reclaim up to one frame's unused slots.
    // A second late frame must make progress even under sustained load.
    if(frameStart===undefined||!renderQueue.size){
      if(renderQueue.size)flushRenderQueue(MESH_SLOTS,MESH_MS);
      remeshCarry=0;meshDeferred=false;
    }else{
      const limit=MESH_SLOTS+remeshCarry,start=remeshCount;
      const available=min(MESH_MS,frameStart+MESH_DEADLINE_MS-clockNow());
      if(meshDeferred||available>=1)flushRenderQueue(limit,max(1,available));
      const built=remeshCount-start;
      meshDeferred=renderQueue.size>0&&built===0;
      remeshCarry=renderQueue.size?min(MESH_SLOTS,limit-built):0;
    }
    if(betweenSteps&&frameStart!==undefined){
      // Leave room in the 8.33 ms presentation interval for both draws.
      const deadline=frameStart+4;
      let ready=true;
      for(const b of dynamicBodies){
        if(b.removed)continue;
        if(b.massDirty){ready=false;break;}
        if(!b.pointsDirty)continue;
        if(clockNow()>=deadline){ready=false;break;}
        buildBodyPoints(b);
      }
      if(ready&&!pendingRevision&&contactCount>=64&&clockNow()<deadline)stageContacts();
    }
    refreshDebrisInstances();
    refreshSprites(smokePool);refreshSprites(glowPool);
  }
  function stats(){
    let voxels=0,awake=0;
    for(const st of structures)voxels+=st.activeN;
    for(const b of dynamicBodies)if(!b.sleeping)awake++;
    return{structures:structures.length,voxels,chunks:dynamicBodies.length,bodies:dynamicBodies.length,
      awake,sleeping:dynamicBodies.length-awake,debris:debrisCount,fires:fires.length,
      sprites:smokePool.count+glowPool.count,contacts:contactCount,remeshes:remeshCount,
      lights:lightPool.reduce((n,e)=>n+(e.light.intensity>0.01?1:0),0),
      scorch:scorchAlpha.array.subarray(0,scorchCount).reduce((n,a)=>n+(a>0?1:0),0),
      detonations:detonations.length};
  }
  function materialIndex(kind,color){return paletteFromColor(kindFromName(kind),color);}
  // Compile the large-grid numerical loops while the level loads. Use the
  // real grid read-only and scratch marks only. In particular, do not draw
  // random fracture seeds, create bodies, or run an extra simulation tick.
  function primeImpactKernels(st){
    const indices=occupiedCells(st),n=st.indexCount;
    ensureMark(st);
    collectConnected(st,indices[0],nextMarkEpoch(),0,true);
    collectConnected(st,indices[0],nextMarkEpoch(),0,false);
    // These run for the first time on a whole falling storey. Use
    // the same lattice-ordered cells and scratch arrays at cook time.
    findMajority(st,indices);
    accumulateMass(st.vox,indices,n,st.nx,st.ny,st.nz,st.vs);
    const cells=indices.subarray(0,n);
    islandBounds(st,cells);
    nearestSolid(st,st.com,indices);
    projectLayers(st,indices,n,0,1,0);
    for(let k=0;k<4;k++){
      const i=indices[(k*n/4)|0];
      fractureSeeds[k*3]=(i%st.nx+0.5)*st.vs;
      fractureSeeds[k*3+1]=((i/st.layer|0)+0.5)*st.vs;
      fractureSeeds[k*3+2]=(((i/st.nx)|0)%st.nz+0.5)*st.vs;
    }
    fractureOffsets.fill(0);
    labelFractures(st,indices,n,4);
    partitionFractures(indices,n,4);
    fractureOffsets.fill(0);
    // No layer projection is live at cook time. Its eight bytes per
    // cell fit six independent byte fields for a dry partition move.
    const temp=new Uint8Array(crushDepth.buffer,0,st.count*6);
    const channel=k=>temp.subarray(st.count*k,st.count*(k+1));
    movePartition(cells,st.nx,st.nz,channel(0),channel(1),channel(2),fractureCells,
      channel(3),channel(4),channel(5),st.nx,st.nz,0,0,0);
  }
  /* After authoring: let props released as bodies (furniture, barrels)
     come to rest, then size every undamaged structure's bonds for the
     furniture and props it now carries. */
  function settleWorld(seconds){
    const steps=Math.round((seconds===undefined?0.75:seconds)/PHYSICS_STEP);
    for(let i=0;i<steps;i++)fixedStep(PHYSICS_STEP);
    for(const b of dynamicBodies){
      if(b.removed)continue;
      if(!b.sleeping){b.sleeping=true;b.vel.set(0,0,0);b.angVel.set(0,0,0);}
      b.prevPos.copy(b.pos);b.prevQ.copy(b.q);
    }
    for(const st of structures)if(st.integrity&&!st.damaged)designIntegrity(st);
    integrityQueue.clear();
    for(const st of structures)if(st.integrity)st.integrity.queued=false;
    flushRenderQueue(Infinity,Infinity);
    // Reserve one reusable workspace for the largest possible release
    // during world cooking. Later procedural additions grow it on demand.
    let cells=0,height=0,corners=0,volume=0,largest=null;
    for(const st of structures){
      if(!st.activeN)continue;
      batchChunks(st);
      if(st.activeN>cells){cells=st.activeN;largest=st;}
      height=max(height,st.ny);
      corners=max(corners,(st.nx+1)*(st.ny+1)*(st.nz+1));
      volume=max(volume,st.count);
    }
    reserveSearch(cells,height);reserveFlood(cells);reserveFracture(cells);reserveCorners(corners);
    if(volume>crushDepth.length)crushDepth=new Float64Array(volume);
    if(cells>=8192)primeImpactKernels(largest);
    syncVisuals();
  }
  /* Body-local attachment helpers (used by planted charges). Static bodies
     use world axes from their grid corner; dynamic ones their rigid frame. */
  function toBodyLocal(b,p,out){
    if(b.isStatic)return out.set(p.x-b.origin.x,p.y-b.origin.y,p.z-b.origin.z);
    return bodyLocalPoint(b,p.x,p.y,p.z,out);
  }
  function fromBodyLocal(b,l,out){
    if(b.isStatic)return out.set(b.origin.x+l.x,b.origin.y+l.y,b.origin.z+l.z);
    return bodyWorldPoint(b,l.x,l.y,l.z,out);
  }
  function toBodyLocalDirection(b,d,out){
    if(b.isStatic)return out.copy(d);
    const R=b.R;
    return out.set(R[0]*d.x+R[3]*d.y+R[6]*d.z,R[1]*d.x+R[4]*d.y+R[7]*d.z,R[2]*d.x+R[5]*d.y+R[8]*d.z);
  }
  function fromBodyLocalDirection(b,d,out){
    if(b.isStatic)return out.copy(d);
    const R=b.R;
    return out.set(R[0]*d.x+R[1]*d.y+R[2]*d.z,R[3]*d.x+R[4]*d.y+R[5]*d.z,R[6]*d.x+R[7]*d.y+R[8]*d.z);
  }
  function isBodyAlive(b){return !!b&&!b.removed&&b.activeN>0;}
  function solidNearLocal(b,l,r){
    const vs=b.vs;
    const x0=Math.max(0,Math.floor((l.x-r)/vs)),x1=Math.min(b.nx-1,Math.floor((l.x+r)/vs));
    const y0=Math.max(0,Math.floor((l.y-r)/vs)),y1=Math.min(b.ny-1,Math.floor((l.y+r)/vs));
    const z0=Math.max(0,Math.floor((l.z-r)/vs)),z1=Math.min(b.nz-1,Math.floor((l.z+r)/vs));
    for(let y=y0;y<=y1;y++)for(let z=z0;z<=z1;z++)for(let x=x0;x<=x1;x++)
      if(b.vox[(y*b.nz+z)*b.nx+x])return true;
    return false;
  }

  return{
    registerBuilding,blast,blastStructure,blastChunks,blastDebris,damageAt,damagePath,damageChunk,
    update,syncVisuals,surfaceAlive,pushPlayer,stats,emitDebris,structures,chunks,debrisMesh,
    explode,carveSphere,bore:boreBody,ignite,material:materialIndex,kinds:KIND,
    bodyForMesh,emitSmoke,emitDust,emitFlame,emitSpark,solidAt:staticSolidAt,
    wakeRegion,fires,applyImpulseAt,setBodyFaded,flashLight,addScorch,
    toBodyLocal,fromBodyLocal,toBodyLocalDirection,fromBodyLocalDirection,isBodyAlive,solidNearLocal,
    fractureBody,settleWorld,prepareDraws,
    get boundsRevision(){return boundsRevision;},
    get physicsStep(){return PHYSICS_STEP;}
  };
};

})(window);
