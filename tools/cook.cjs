// One-way conversion of the authored level and rigs. No browser or GPU.
'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const zlib = require('node:zlib');
const {createFakeBrowser} = require('../tests/support/fake-browser.cjs');
const context = vm.createContext(createFakeBrowser({seed: 42}).sandbox);
const run = source => vm.runInContext(source, context);
for (const path of ['js/settings.js', 'voxel_physics.js', ...[
  'core','destruction','world','combat','climbing','player-controller','player-character',
  'ui-effects','rigid-body','actors','vehicles','military-vehicles','military-voxel-models'
].map(n=>'js/'+n+'.js')]) {
  // Read the private palette without changing the reference engine.
  const source = fs.readFileSync(path, 'utf8').replace('registerBuilding,blast,blastStructure,',
    'palKind,palR,palG,palB,registerBuilding,blast,blastStructure,');
  vm.runInContext(source, context, {filename:path});
}
function cook(){
  spawnWorldVehicles();
  updateCam(1/60);updateGuy(1/60);
  scene.updateMatrixWorld(true);
  buildGraph();
  const v=voxelPhysics, geometry=[], ids=new Map();
  const palette=Array.from(v.palKind,(k,i)=>[k,v.palR[i],v.palG[i],v.palB[i]]);
  const grids=[...v.structures,...v.chunks].filter(b=>b.activeN).map(b=>({
    id:b.id, size:[b.nx,b.ny,b.nz], step:b.vs, cells:Array.from(b.vox),
    origin:(b.isStatic?b.origin:b.com.clone().applyQuaternion(b.q).negate().add(b.pos)).toArray(),
    rot:b.q.toArray(), fixed:b.isStatic, anchor:b.anchorBase, loads:b.simulateLoads,strength:b.bondScale,
    explosive:b.explosive, name:b.mesh.name||''
  }));
  const holds=HOLDS.map((h,i)=>{
    const point=V(),normal=V();
    holdSurfaceAnchor(h,point,normal);
    return {point:point.toArray(),normal:normal.toArray(),root:hangPos(i).toArray(),
      grid:h.mesh.userData.voxelStructure?.id||0, up:h.up, down:h.down, side:h.side,
      vault:h.vault?.toArray()};
  });
  function meshId(g){
    if(!ids.has(g)){
      const {position,normal}=g.attributes,vertices=[];
      for(let i=0;i<position.count;i++)
        vertices.push(...V().fromBufferAttribute(position,i).toArray(),...V().fromBufferAttribute(normal,i).toArray());
      ids.set(g,geometry.length);
      geometry.push({vertices,indices:Array.from(g.index?.array||Array.from({length:position.count},(_,i)=>i))});
    }
    return ids.get(g);
  }
  const cube=meshId(new THREE.BoxGeometry());
  const ball=meshId(new THREE.SphereGeometry(0.5,10,7));
  const plane=meshId(new THREE.PlaneGeometry());
  function model(root,base,parts=new Map()){
    root.updateWorldMatrix(true,true);
    const nodes=[];
    root.traverseVisible(m=>{
      if(!m.isMesh||!m.material.visible)return;
      const local=base.clone().multiply(m.matrixWorld);
      const instances=[];
      if(m.isInstancedMesh)for(let i=0;i<m.count;i++){
        const mat=new THREE.Matrix4(),rgb=new THREE.Color();
        m.getMatrixAt(i,mat);if(m.instanceColor)m.getColorAt(i,rgb);
        instances.push([...mat.elements,...rgb.toArray()]);
      }
      let joint=m;
      while(joint&&!parts.has(joint))joint=joint.parent;
      nodes.push({mesh:meshId(m.geometry),matrix:local.elements,instances,
        tint:[...m.material.color.toArray(),m.material.opacity],unlit:!!m.material.isMeshBasicMaterial,
        joint:parts.get(joint)||'',pivot:joint?base.clone().multiply(joint.matrixWorld).elements.slice(12,15):[0,0,0]});
    });
    return nodes;
  }
  const inverse=root=>root.matrixWorld.clone().invert();
  const actors=[...enemies,...dummies].map(a=>{
    ensureActorPartHealth(a);
    return {pos:a.pos.toArray(),path:(a.path||[]).map(p=>p.toArray()),hp:a.hp,cooldown:a.cooldown||0,
      parts:Object.values(a.partStates).map(s=>({name:s.name,hp:s.hp,pivot:s.holder.position.toArray(),
        model:model(s.holder,inverse(s.holder)),center:s.center.clone().applyMatrix4(s.mesh.matrix).toArray(),
        size:s.size.toArray(),rot:s.holder.quaternion.toArray()}))};
  });
  const packs=pickups.map(p=>p.pos.toArray());
  const pack=model(pickups[0].group,inverse(pickups[0].group));
  const fleet=vehicles.map(v=>{
    let track=null;
    const joints=new Map([[v.steeringWheel,'steer']]);
    for(const w of v.wheels)joints.set(w.pivot,w.front?'front':'wheel');
    if(v.equipment){
      const e=v.equipment;
      for(const r of e.rotors)joints.set(r.mesh,'rotor'+r.axis);
      for(const w of e.roadWheels)joints.set(w,v.spec.flight?'gear':'road');
      if(e.trackMesh){
        joints.set(e.trackMesh,'track');
        const link=e.tracks[0];
        track={half:link.halfLength,y:link.centerY,radius:link.radius,
          x:Math.abs(link.mesh.position.x),cells:e.trackCells.map(c=>c.toArray())};
      }
      if(e.turret)joints.set(e.turret,'turret');
      if(e.fanDoor)joints.set(e.fanDoor,'door');
    }
    const base=inverse(v.mesh);
    drivenVehicle=v;poseVehicleDriver(v);
    return {...v.spec,track,pos:v.mesh.position.toArray(),half:v.body.half.toArray(),
      model:model(v.mesh,base,joints),driver:model(guy,base)};
  });
  drivenVehicle=null;
  camYaw=targetYaw=0;
  moveFwd.set(0,0,-1);moveRight.set(1,0,0);
  const atFeet=()=>new THREE.Matrix4().makeTranslation(...player.pos.clone().negate().toArray());
  function pose(base=atFeet()){
    updateCam(1/60);updateGuy(1/60);
    const meshes=model(guy,base);
    const muzzle=V().fromArray(weaponMuzzlePoints[playerWpn.cur]).applyMatrix4(gunGroup.matrixWorld).applyMatrix4(base);
    return {meshes,muzzle:muzzle.toArray()};
  }
  const weapons=['pistol','rifle','shotgun','rpg','cannon','charge'].map(name=>{
    playerWpn.cur=name;updateGunVisual();
    function frame(pitch=0,speed=0,phase=0,run=false,jump=0,recoil=0){
      camPitch=targetPitch=pitch;
      walkAmt=speed;walkPhase=phase-(14.2+(run?7.2:0))/60;sprinting=run;weaponSprint=+run;
      player.vel.set(0,jump,-speed);player.onGround=!jump;
      weaponRecoilKick=recoil;weaponRecoilPitch=recoil*0.14;
      heading=player.heading=Math.PI;
      if(!speed)for(let i=0;i<24;i++){updateCam(1/60);updateGuy(1/60)}
      return pose();
    }
    frame();
    const idle=frame();
    const sample=f=>({bones:f.meshes.map(m=>m.matrix),muzzle:f.muzzle});
    const cycle=run=>Array.from({length:32},(_,i)=>sample(frame(0,run?8.4375:6.75,(i%16)*Math.PI/8,run))).slice(16);
    const clips={idle:sample(idle),up:sample(frame(-0.42)),down:sample(frame(1.25)),
      kick:sample(frame(0,0,0,false,0,1)),rise:sample(frame(0,0,0,false,7)),fall:sample(frame(0,0,0,false,-7)),
      walk:cycle(false),sprint:cycle(true)};
    frame();
    return {name,model:idle.meshes,...clips};
  });
  const anchor=holds.findIndex(h=>h.normal[2]>0.99&&h.point[1]>3&&h.vault&&
    h.down.some(j=>holds[j].normal[2]>0.99));
  const from=holds[anchor].down.find(j=>holds[j].normal[2]>0.99);
  player.pos.fromArray(holds[from].root);player.mode='hang';player.hold=from;
  for(let i=0;i<30;i++)updateGuy(1/60);
  const transfer=[];
  player.mode='move';player.moveFrom=from;player.moveTo=anchor;
  const a=hangPos(from),b=hangPos(anchor);
  player.moveDuration=Math.max(0.26,a.distanceTo(b)/2.2);
  for(let i=0;i<=16;i++){
    const t=i/16;player.attachT=t*player.moveDuration;
    player.pos.lerpVectors(a,b,t*t*(3-2*t));transfer.push(pose().meshes);
  }
  player.hold=anchor; player.moveFrom=player.moveTo=anchor;
  player.pos.fromArray(holds[anchor].root);player.mode='hang';
  for(let i=0;i<24;i++)updateGuy(1/60);
  const hang=pose().meshes;
  const climb=[];
  if(startVault()){
    for(let i=0;i<=12;i++){
      player.vaultT=i/12;
      vaultStep(0);
      climb.push(pose().meshes);
    }
  }
  return {geometry,cube,ball,plane,palette,grids,holds,actors,packs,pack,fleet,weapons,hang,transfer,climb};
}
const data=run('('+cook.toString()+')()');
const json=JSON.stringify(data,(_,v)=>{
  if(typeof v!=='number')return v;
  if(!Number.isFinite(v))throw Error('Non-finite model data');
  return Math.round(v*1e6)/1e6;
});
fs.writeFileSync('assets/city.json.gz',zlib.gzipSync(json,{level:9}));
console.log(data.grids.length,'grids,',data.holds.length,'holds,',data.geometry.length,'meshes,',data.climb.length,'mantle poses');
