/* Authored voxel silhouettes. Each moving assembly gets an instanced surface
   mesh; decorative voxels do not become thousands of separate rigid bodies. */
function militaryVoxelCanvas(parent,step=0.1){
  const cells=new Map();
  const key=(x,y,z)=>x+','+y+','+z;
  function fill(bounds,test,color){
    const [x0,y0,z0,x1,y1,z1]=bounds;
    for(let x=Math.floor(x0/step);x<=Math.ceil(x1/step);x++)
      for(let y=Math.floor(y0/step);y<=Math.ceil(y1/step);y++)
        for(let z=Math.floor(z0/step);z<=Math.ceil(z1/step);z++){
          const px=x*step,py=y*step,pz=z*step;
          if(px<x0-step*0.01||px>x1+step*0.01||py<y0-step*0.01||py>y1+step*0.01||pz<z0-step*0.01||pz>z1+step*0.01||!test(px,py,pz))continue;
          const k=key(x,y,z);
          if(color===null)cells.delete(k);else cells.set(k,{x,y,z,color});
        }
  }
  const box=(x,y,z,w,h,d,color)=>fill([x-w/2,y-h/2,z-d/2,x+w/2,y+h/2,z+d/2],()=>true,color);
  const ellipsoid=(x,y,z,rx,ry,rz,color)=>fill([x-rx,y-ry,z-rz,x+rx,y+ry,z+rz],
    (a,b,c)=>((a-x)/rx)**2+((b-y)/ry)**2+((c-z)/rz)**2<=1,color);
  const cylinder=(x,y,z,r,length,axis,color)=>{
    const ext=[r,r,r];ext[axis]=length/2;
    fill([x-ext[0],y-ext[1],z-ext[2],x+ext[0],y+ext[1],z+ext[2]],(a,b,c)=>{
      const p=[a-x,b-y,c-z];return p[(axis+1)%3]**2+p[(axis+2)%3]**2<=r*r;
    },color);
  };
  function loft(sections,color){
    for(let i=1;i<sections.length;i++){
      const a=sections[i-1],b=sections[i];
      fill([-Math.max(a[1],b[1])/2,Math.min(a[2],b[2]),a[0],Math.max(a[1],b[1])/2,Math.max(a[3],b[3]),b[0]],(x,y,z)=>{
        const t=(z-a[0])/(b[0]-a[0]),w=a[1]+(b[1]-a[1])*t,lo=a[2]+(b[2]-a[2])*t,hi=a[3]+(b[3]-a[3])*t;
        return y>=lo&&y<=hi&&Math.abs(x)<=w/2-Math.max(0,y-(hi-0.15))*0.4;
      },color);
    }
  }
  function finish(belt){
    const surface=[];
    for(const c of cells.values())if([[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(d=>
      !cells.has(key(c.x+d[0],c.y+d[1],c.z+d[2]))))surface.push(c);
    const matrix=new THREE.Matrix4(),color=new THREE.Color();
    let count=0;
    for(const glazing of [false,true]){
      const group=surface.filter(c=>(c.color===0x335d70)===glazing);if(!group.length)continue;
      const instances=group.length*(belt?belt.tracks.length:1);
      const mesh=new THREE.InstancedMesh(new THREE.BoxGeometry(step*0.96,step*0.96,step*0.96),
        new THREE.MeshLambertMaterial({transparent:glazing,opacity:glazing?0.38:1,depthWrite:!glazing}),instances);
      const bounds=new THREE.Box3(),point=new THREE.Vector3();
      for(let i=0;i<group.length;i++){
        const c=group[i];matrix.makeTranslation(c.x*step,c.y*step,c.z*step);mesh.setMatrixAt(i,matrix);
        bounds.expandByPoint(point.set(c.x*step,c.y*step,c.z*step));
        const noise=(((c.x*73856093)^(c.y*19349663)^(c.z*83492791))>>>0)%11;
        color.setHex(c.color).multiplyScalar(0.92+noise*0.012);mesh.setColorAt(i,color);
      }
      // Three r128 culls against the geometry's sphere. Fit all instances
      // in the pivot's local space so the same bound works in both passes.
      bounds.expandByScalar(step/2);
      if(belt){
        const link=belt.tracks[0],r=link.radius+bounds.max.length();
        bounds.min.set(-Math.abs(link.mesh.position.x)-r,link.centerY-r,-link.halfLength-r);
        bounds.max.set(-bounds.min.x,link.centerY+r,-bounds.min.z);
        belt.trackMesh=mesh;
        belt.trackCells=group.map(c=>new THREE.Vector3(c.x*step,c.y*step,c.z*step));
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        const colors=mesh.instanceColor.array;
        for(let i=1;i<belt.tracks.length;i++)colors.copyWithin(i*group.length*3,0,group.length*3);
      }
      mesh.geometry.boundingSphere=bounds.getBoundingSphere(new THREE.Sphere());
      mesh.instanceMatrix.needsUpdate=true;mesh.instanceColor.needsUpdate=true;
      mesh.castShadow=!glazing;mesh.receiveShadow=true;mesh.frustumCulled=true;
      mesh.userData.militaryVoxels=true;mesh.userData.voxelSize=step;parent.add(mesh);count+=instances;
    }
    return count;
  }
  return {box,ellipsoid,cylinder,loft,fill,finish};
}
function buildMilitaryVoxelModel(type,root,equipment,wheels){
  // Hide only the old drawing surfaces. Keep their pivots and physical hulls.
  root.traverse(mesh=>{if(mesh.isMesh){mesh.material=mesh.material.clone();mesh.material.visible=false;}});
  const sand=0xbca77a,edge=0x8e805e,dark=0x252a27,rubber=0x171b1c,glass=0x335d70;
  const olive=0x424c38,gray=0x7d878b,mark=0xd0d2c5;
  const v=militaryVoxelCanvas(root,0.1);
  let count=0;
  if(type==='humvee'){
    v.box(0,-0.18,0,2.12,0.4,4.45,sand);
    v.loft([[-2.4,1.85,-0.12,0.24],[-1.2,2.1,-0.12,0.5]],sand);
    v.box(0,0.72,0.12,2.02,1.3,2.65,sand);
    v.box(0,0.82,0.12,1.72,1.25,2.4,null);
    v.box(0,1.39,0.12,2.12,0.13,2.75,sand);
    for(const side of [-1,1]){
      for(const z of [-0.55,0.7]){
        v.box(side*1.02,0.98,z,0.12,0.5,0.95,glass);
        v.box(side*1.04,0.45,z,0.12,0.48,1.05,edge);
        v.box(side*1.12,0.63,z+0.28,0.1,0.09,0.23,dark);
      }
      v.box(side*1.02,0.88,0.08,0.15,0.9,0.1,sand);
      v.box(side*1.19,0.79,-1.05,0.22,0.2,0.14,dark);
      for(const z of [-1.54,1.54])v.box(side*1.06,0.03,z,0.45,0.18,1.2,sand);
      v.box(side*0.81,0.12,-2.4,0.3,0.24,0.12,0xe9ddb0);
    }
    for(const x of [-0.5,0.5])v.box(x,1.03,-1.24,0.82,0.5,0.1,glass);
    for(let i=-3;i<=3;i++)v.box(i*0.16,0.03,-2.43,0.09,0.28,0.12,dark);
    v.box(0,-0.24,-2.52,2.42,0.15,0.2,dark);
    v.cylinder(0,1.52,0.3,0.38,0.15,1,edge);
    v.box(0,1.72,-0.05,0.19,0.22,0.65,dark);v.box(0,1.78,-0.68,0.1,0.1,0.65,dark);
    v.box(0.84,1.05,1.85,0.1,1.2,0.1,dark);
  }else if(type==='abrams'||type==='bradley'){
    const tank=type==='abrams',length=tank?7.8:6.4,width=tank?3.7:3.3;
    v.loft([[-length/2,2.5,-0.4,-0.05],[-length*.3,width-.55,-0.42,0.55],[length*.4,width-.55,-0.42,0.6],[length/2,2.8,-0.25,0.45]],sand);
    if(!tank)v.box(0,0.5,1.25,2.65,0.75,2.45,sand);
    for(const side of [-1,1]){
      for(let i=0;i<7;i++){
        v.box(side*(width/2-0.32),0.04,(i/6-0.5)*length*.82,0.33,0.58,length*.105,sand);
        v.box(side*(width/2-0.12),0.02,(i/6-0.5)*length*.82,0.08,0.1,0.12,edge);
      }
      v.box(side*(width/2-.3),-.35,length*.42,0.55,0.65,0.12,dark);
    }
    for(let i=0;i<12;i++)v.box(0,0.64,length*.21+i*.12,1.5,0.08,0.06,dark);
    v.cylinder(equipment.seat.x,0.57,equipment.seat.z,0.33,0.12,1,dark);
    v.box(equipment.seat.x,0.58,equipment.seat.z,0.42,0.2,0.38,null);
    const t=militaryVoxelCanvas(equipment.turret,0.075);
    t.loft(tank?[[-1.8,1.45,0.58,0.83],[-0.65,2.8,0.55,1.25],[1.55,2.5,0.6,1.22]]:
      [[-1.1,1.12,0.57,1.0],[-0.5,1.85,0.55,1.36],[1.0,1.65,0.58,1.3]],sand);
    const barrelLength=tank?4.6:2.8,barrelStart=tank?-1.35:-0.95;
    t.cylinder(0,1.0,barrelStart-barrelLength/2, tank?0.13:0.075,barrelLength,2,edge);
    t.cylinder(0,1.0,barrelStart-.55,tank?0.2:0.12,0.45,2,dark);
    t.cylinder(0,1.0,barrelStart-barrelLength,0.14,0.15,2,dark);
    for(const side of [-1,1]){
      t.box(side*1.12,0.92,1.05,0.12,0.5,1.45,edge);
      for(let i=0;i<4;i++)t.box(side*1.03,1.03,-0.35+i*.16,0.12,0.14,0.1,dark);
    }
    t.cylinder(.5,1.32,.2,.3,.15,1,edge);t.box(.5,1.52,-.1,.15,.18,.8,dark);
    t.box(.5,1.55,-.8,.075,.075,.8,dark);t.box(.9,1.58,.6,.075,.9,.075,dark);
    if(!tank){t.box(-1.05,1.23,0,.45,.4,1.25,olive);t.box(-1.05,1.23,-.66,.4,.32,.075,dark);}
    count+=t.finish();
    // Both belts share one draw and one shadow draw for all 96 moving links.
    const belt=militaryVoxelCanvas(root,.065);
    belt.box(0,0,0,.62,.065,.195,dark);count+=belt.finish(equipment);
  }else if(type==='blackhawk'){
    v.loft([[-4.2,.8,-.1,.6],[-3.4,2,-.35,1.25],[-1.5,2.25,-.4,1.45],[1.1,2.2,-.3,1.35],[2.0,.75,.0,.65]],olive);
    v.box(0,.84,-2.5,1.72,1.32,1.65,null);
    v.box(0,1.44,-2.47,1.95,.12,1.95,olive);
    v.fill([-.9,.78,-3.9,.9,1.32,-3.3],(x,y,z)=>Math.abs(x)>.08&&y>.78+(z+3.9)*.55,glass);
    for(const side of [-1,1]){
      v.box(side*.47,1.02,-3.48,.78,.72,.12,glass);
      v.box(side*1.02,.97,-2.58,.12,.72,1.14,glass);
      v.box(side*1.13,.9,-.3,.1,.85,1.8,dark);
      v.box(side*1.16,1.07,-.3,.1,.48,1.55,glass);
      v.box(side*1.13,1.48,-.3,.1,.1,2.1,edge);
      v.cylinder(side*.58,1.48,0,.35,2.0,2,olive);
      v.cylinder(side*.58,1.48,1.02,.23,.2,2,dark);
      v.box(side*1.18,-.36,-1,.1,.65,.1,dark);
    }
    v.loft([[1.5,.65,.12,.6],[4.9,.22,.45,.7]],olive);
    v.fill([-.12,.5,3.8,.12,1.9,4.95],(x,y,z)=>z>3.8+(y-.5)*.35,olive);
    v.box(0,.7,3.8,2.5,.1,.5,olive);v.cylinder(0,1.7,-.25,.22,.5,1,dark);
    for(const rotor of equipment.rotors){
      const c=militaryVoxelCanvas(rotor.mesh,.075);
      if(rotor.axis==='y'){c.box(0,0,0,10.5,.075,.225,dark);c.box(0,0,0,.225,.075,10.5,dark);}
      else{c.box(0,0,0,.075,1.65,.15,dark);c.box(0,0,0,.075,.15,1.65,dark);}
      count+=c.finish();
    }
  }else{
    v.loft([[-5.05,.1,-.04,.04],[-3.5,1.25,-.28,.35],[-1.1,2.15,-.4,.55],[1.7,1.95,-.38,.42],[4.7,1.0,-.3,.26],[5,.8,-.22,.2]],gray);
    v.ellipsoid(0,.42,-2.65,.64,.72,1.16,glass);
    v.ellipsoid(0,.42,-2.65,.51,.61,1.0,null);
    for(const side of [-1,1]){
      v.fill([side<0?-4:0,.05,-1.7,side<0?0:4,.2,2.3],(x,y,z)=>{
        const a=Math.abs(x);return a>=.6&&z>=-1.7+(a-.6)*.92&&z<=1.65+(a-.6)*.17;
      },gray);
      v.fill([side<0?-2.2:0,.3,2.5,side<0?0:2.2,.42,4.55],(x,y,z)=>z>=2.5+Math.abs(x)*.5&&z<=4.5-Math.abs(x)*.05,gray);
      v.fill([-1.4,.3,2.45,1.4,1.72,4.2],(x,y,z)=>Math.abs(x-side*(.65+(y-.3)*.28))<.085&&z>=2.45+(y-.3)*.45&&z<=4.2-(y-.3)*.16,gray);
      v.box(side*.91,-.02,-.72,.42,.45,1.45,dark);
      v.box(side*2,.22,1.3,.3,.075,.45,mark);
    }
    v.cylinder(0,0,4.85,.48,.35,2,edge);v.cylinder(0,0,5.05,.37,.15,2,dark);
    for(let i=0;i<7;i++)v.box(0,.58,-.8+i*.13,.8,.06,.045,edge);
    v.box(0,-.25,-3.1,.075,.7,.075,dark);
  }
  // Seats and controls remain in the same frame as the visible seated rig.
  const seat=equipment.seat;
  v.box(seat.x,seat.y-.12,seat.z,.52,.12,.55,dark);
  v.box(seat.x,seat.y+.18,seat.z+.27,.52,.5,.1,dark);
  count+=v.finish();
  // Keep one fine voxel control ring on the existing steering pivot.
  const steering=root.children.find(child=>child.isGroup&&child.children.some(m=>m.geometry&&m.geometry.type==='TorusGeometry'));
  if(steering){const c=militaryVoxelCanvas(steering,.04);c.cylinder(0,0,0,.22,.04,2,dark);
    c.cylinder(0,0,0,.17,.08,2,null);c.box(0,0,0,.4,.04,.04,dark);count+=c.finish();}
  for(const wheel of equipment.roadWheels){
    const c=militaryVoxelCanvas(wheel,.065),r=wheel.userData.radius;
    c.cylinder(0,0,0,r,.28,1,rubber);c.cylinder(0,0,0,r*.57,.32,1,type==='blackhawk'||type==='f35'?edge:sand);
    c.cylinder(0,0,0,r*.2,.39,1,dark);count+=c.finish();
  }
  for(const wheel of wheels){
    const c=militaryVoxelCanvas(wheel.tire,.065),r=VEHICLE_TYPES[type].wheel;
    c.cylinder(0,0,0,r,.34,1,rubber);c.cylinder(0,0,0,r*.56,.38,1,edge);count+=c.finish();
  }
  // The hull and original fixtures still drive collision and animation.
  // Only transforms on paths to a rendered surface need per-frame updates.
  const paths=new Set();
  root.traverse(node=>{
    if(!node.userData.militaryVoxels)return;
    for(let p=node;p!==root;p=p.parent)paths.add(p);
  });
  equipment.drawNodes=[];
  root.traverse(node=>{
    if(node===root)return;
    if(paths.has(node))equipment.drawNodes.push(node);
    else if(node.isMesh&&!node.material.visible)node.visible=false;
  });
  equipment.voxelCount=count;equipment.voxelResolution=0.1;
}
