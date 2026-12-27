/* Weapons, projectiles, explosions, and structural damage. Loaded in order from index.html. */
/* Every weapon is also a voxel tool. `power` is the hardest material it can
   remove outright (glass 0.03, wood 0.2, brick 0.46, concrete 0.6, metal 0.84);
   harder voxels inside the bore accumulate chip damage instead. */
const WEAPONS={
  pistol:{name:'PISTOL',dmg:22,rof:0.16,spread:0,
    voxel:{power:0.27,radius:0.07,length:0.3,maxVoxels:3,impulse:35}},
  rifle:{name:'RIFLE',dmg:14,rof:0.09,spread:0,
    voxel:{power:0.34,radius:0.08,length:0.5,maxVoxels:4,impulse:45}},
  shotgun:{name:'SHOTGUN',dmg:9,rof:0.55,spread:0.08,pellets:7,
    voxel:{power:0.31,radius:0.1,length:0.28,maxVoxels:3,impulse:42}},
  /* The slot-four launcher is intentionally absurd: full-strength rockets at
     an automatic-rifle cadence. The renderer/physics side keeps a separate
     live-projectile cap so holding the trigger into open sky stays bounded. */
  /* Plant sticky cutting charges on any surface, then detonate them in
     sequence with F. Each charge cuts heavy concrete and steel. */
  charge:{name:'CHARGES',displayName:'DEMOLITION CHARGES',dmg:0,rof:0.22,spread:0,plant:true,
    blast:{radius:1.5,power:1.45,impulse:0.8,fire:0.15,debrisBudget:120}},
  rpg:{name:'RPG',displayName:'MACHINE RPG',dmg:250,rof:0.075,
    spread:0,projectile:'rocket',automatic:true,
    blast:{radius:2.5,power:1.05,impulse:1,fire:0.35}},
  cannon:{name:'CANNON',displayName:'A-10 20MM CANNON',
    dmg:110,rof:0.028,spread:0.003,automatic:true,
    structuralPower:2.65,structureDamage:12,cellDamage:12,cellThreshold:4.2,
    structurePenetration:3.2,structureRadius:0.66,structureCells:8,
    debrisKick:4.8,impactForce:15,tracerScale:1.55,
    impactColor:0xffb34d,
    /* 20 mm high-explosive incendiary: a deep bore plus a small burst. */
    voxel:{power:0.8,radius:0.24,length:1.3,maxVoxels:30,impulse:300,debris:5},
    burst:{radius:0.7,power:0.72,impulse:0.2,fire:0.04,scorch:true}}
};
const playerWpn={cur:'cannon',cooldown:0,shotSerial:0};
const weaponShotSounds={
  PISTOL:Sfx.pistol,RIFLE:Sfx.rifle,SHOTGUN:Sfx.shotgun,
  RPG:Sfx.rpg,CANNON:Sfx.cannon
};
const shotTargets=[];
const shotCameraHits=[],shotWorldHits=[];
function actorIntersectsShotCorridor(actor,origin,dir,far){
  if(!origin||!dir||!actor||!actor.pos)return true;
  const rx=actor.pos.x-origin.x,ry=actor.pos.y+1.1-origin.y,
    rz=actor.pos.z-origin.z;
  const along=rx*dir.x+ry*dir.y+rz*dir.z;
  const radius=2.2;
  if(along<-radius||along>(far||SHOT_MAX_DISTANCE)+radius)return false;
  const closest=Math.max(0,Math.min(far||SHOT_MAX_DISTANCE,along));
  const dx=rx-dir.x*closest,dy=ry-dir.y*closest,dz=rz-dir.z*closest;
  return dx*dx+dy*dy+dz*dz<=radius*radius;
}
function collectShotTargets(origin,dir,far){
  shotTargets.length=0;
  /* Query the exact same solid meshes through the world XZ broadphase. The old
     path raycast every instance in all four skyscrapers twice per cannon round,
     even when those buildings were behind the player. Bounds are conservative,
     so this only removes impossible candidates—not any valid hit. */
  const worldTargets=origin&&dir&&typeof getCameraOccluderCandidates==='function'
    ?getCameraOccluderCandidates(origin,dir,far||SHOT_MAX_DISTANCE)
    :occluders;
  for(const mesh of worldTargets)shotTargets.push(mesh);
  for(const e of enemies)if(e.alive&&actorIntersectsShotCorridor(e,origin,dir,far))
    shotTargets.push(...actorTargetMeshes(e));
  for(const d of dummies)if(d.alive&&actorIntersectsShotCorridor(d,origin,dir,far))
    shotTargets.push(...actorTargetMeshes(d));
  if(shotTargets.indexOf(ground)<0)shotTargets.push(ground);
  return shotTargets;
}
/* Small-arms fire can create several short-lived tracer and impact meshes per
   frame. Recycle the meshes and their per-instance materials so sustained
   fire does not turn visual feedback into a garbage-collection hitch. */
const bulletEffectPools={tracer:[],enemyTracer:[],spark:[]};
function acquireBulletEffect(kind){
  const pool=bulletEffectPools[kind]||bulletEffectPools.tracer;
  let line=pool.pop();
  if(!line){
    const tracer=kind==='tracer'||kind==='enemyTracer';
    const material=tracer
      ?new THREE.MeshBasicMaterial({color:kind==='enemyTracer'?0xff6a35:0xfff066,
        transparent:true,opacity:1.0,depthWrite:false})
      :new THREE.MeshBasicMaterial({color:0xffffff,transparent:true,opacity:1.0,
        blending:THREE.AdditiveBlending,depthWrite:false});
    line=new THREE.Mesh(tracer?geoBullet:geoSpark,material);
    line.userData.bulletEffectKind=kind;
  }
  line.visible=true;
  line.material.opacity=1;
  line.quaternion.identity();
  line.scale.set(1,1,1);
  return line;
}
function releaseBulletEffect(line){
  if(!line)return;
  scene.remove(line);
  line.visible=false;
  line.material.opacity=0;
  const pool=bulletEffectPools[line.userData.bulletEffectKind]||bulletEffectPools.tracer;
  pool.push(line);
}
const shotAimPoint=V(),shotStart=V(),shotBaseDir=V(),shotRayDir=V(),
  shotSpreadRight=V(),shotSpreadUp=V(),shotEnd=V(),shotVector=V(),shotMid=V(),shotAxis=V(),
  rocketLaunchDir=V();
const SHOT_MAX_DISTANCE=120;
const ROCKET_SPEED=45;
const ROCKET_GRAVITY=WORLD_GRAVITY;
const MAX_ACTIVE_ROCKETS=48;
const rocketPrev=V(),rocketTravel=V(),rocketAxis=V();
function updateRockets(dt){
  for(let i=rockets.length-1;i>=0;i--){
    const r=rockets[i];
    const elapsed=Math.min(dt,Math.max(0,r.life));
    rocketPrev.copy(r.pos);
    r.pos.addScaledVector(r.vel,elapsed);
    /* Integrate the same constant-gravity trajectory used by the launch
       solver. The previous semi-implicit step added one extra frame of drop,
       so even a mathematically corrected shot landed below the reticle. */
    r.pos.y-=0.5*ROCKET_GRAVITY*elapsed*elapsed;
    r.vel.y-=ROCKET_GRAVITY*elapsed;
    r.life-=elapsed;
    r.mesh.position.copy(r.pos);
    r.dir.copy(r.vel).normalize();
    r.mesh.quaternion.setFromUnitVectors(UP,r.dir);
    r.trailTimer-=dt;
    if(r.trailTimer<=0){
      r.trailTimer=0.03;
      voxelPhysics.emitSmoke(r.pos.x,r.pos.y,r.pos.z,0.35,false,0.38);
      if(Math.random()<0.6)voxelPhysics.emitFlame(r.pos.x,r.pos.y,r.pos.z,0.32);
    }
    let hit=false,hitPoint=null;
    rocketTravel.subVectors(r.pos,rocketPrev);
    const travel=rocketTravel.length();
    if(travel>0.001){
      rocketAxis.copy(rocketTravel).multiplyScalar(1/travel);
      rc.set(rocketPrev,rocketAxis);rc.far=travel+0.2;rc.near=0.001;
      /* Projectiles collide with every solid visual and voxel actor that the
         reticle can resolve, including roofs, trim, and already-fallen chunks. */
      const hits=rc.intersectObjects(
        collectShotTargets(rocketPrev,rocketAxis,travel+0.2),false);
      if(hits.length){hit=true;hitPoint=hits[0].point.clone();}
    }
    if(!hit&&r.pos.y<0.1){hit=true;hitPoint=r.pos.clone();}
    if(hit){
      scene.remove(r.mesh);
      /* Detonate just inside the struck surface so the crater bites in. */
      if(r.pos.y>=0.1)hitPoint.addScaledVector(rocketAxis,0.18);
      explode(hitPoint);
      rockets.splice(i,1);
    }else if(r.life<=0){
      scene.remove(r.mesh);rockets.splice(i,1);
    }
  }
}
const muzzleProbeOrigin=V(),muzzleProbeDirection=V(),muzzleProbeHits=[];
function resolveMuzzleObstruction(start){
  muzzleProbeOrigin.set(player.pos.x,player.pos.y+1.3,player.pos.z);
  muzzleProbeDirection.subVectors(start,muzzleProbeOrigin);
  const distance=muzzleProbeDirection.length();
  if(distance<0.01)return start;
  muzzleProbeDirection.multiplyScalar(1/distance);
  rc.set(muzzleProbeOrigin,muzzleProbeDirection);rc.near=0;rc.far=distance;
  muzzleProbeHits.length=0;
  rc.intersectObjects(getCameraOccluderCandidates(muzzleProbeOrigin,
    muzzleProbeDirection,distance),false,muzzleProbeHits);
  if(muzzleProbeHits.length)
    start.copy(muzzleProbeHits[0].point).addScaledVector(muzzleProbeDirection,-0.015);
  return start;
}

function resolveCursorShot(start,out){
  /* The fixed reticle represents the centre of the rendered camera. Resolve
     that ray against the visible world first, then converge the physical
     muzzle ray on the same point. The old direction came from the player's
     head and was merely copied to an offset muzzle, so it remained parallel
     to the cursor and missed nearby targets by the full shoulder offset. */
  camera.updateMatrixWorld(true);
  camera.getWorldDirection(tmpDir).normalize();
  shotAimPoint.copy(camera.position).addScaledVector(tmpDir,SHOT_MAX_DISTANCE);
  rc.set(camera.position,tmpDir);rc.far=SHOT_MAX_DISTANCE;rc.near=0.01;
  const targets=collectShotTargets(camera.position,tmpDir,SHOT_MAX_DISTANCE);
  shotCameraHits.length=0;
  const cameraHits=rc.intersectObjects(targets,false,shotCameraHits);
  if(cameraHits.length)shotAimPoint.copy(cameraHits[0].point);
  out.subVectors(shotAimPoint,start);
  /* A camera pressed directly into geometry can resolve a point behind the
     muzzle. Keep the projectile moving forward in that degenerate case; its
     own muzzle ray will still strike the intervening cover immediately. */
  if(out.lengthSq()<0.0001||out.dot(tmpDir)<=0)out.copy(tmpDir);
  else out.normalize();
  return out;
}

function spreadShotDirection(baseDir,amount,out){
  if(amount<=0)return out.copy(baseDir);
  /* Spread belongs in the screen plane around the reticle, not in arbitrary
     world XYZ axes. A centre pellet is supplied separately for the shotgun. */
  shotSpreadRight.crossVectors(baseDir,UP);
  if(shotSpreadRight.lengthSq()<0.0001)shotSpreadRight.set(1,0,0);
  else shotSpreadRight.normalize();
  shotSpreadUp.crossVectors(shotSpreadRight,baseDir).normalize();
  const angle=Math.random()*Math.PI*2;
  const radius=Math.sqrt(Math.random())*amount;
  return out.copy(baseDir)
    .addScaledVector(shotSpreadRight,Math.cos(angle)*radius)
    .addScaledVector(shotSpreadUp,Math.sin(angle)*radius)
    .normalize();
}

function solveRocketLaunch(start,target,directDir,out){
  /* Preserve projectile gravity while zeroing it at the selected range. The
     low ballistic solution makes the rocket pass through the reticle's world
     point instead of inevitably dropping below it. */
  const dx=target.x-start.x,dz=target.z-start.z,dy=target.y-start.y;
  const horizontal=Math.hypot(dx,dz);
  if(horizontal<0.001)return out.copy(directDir);
  const speedSq=ROCKET_SPEED*ROCKET_SPEED;
  const discriminant=speedSq*speedSq-ROCKET_GRAVITY*
    (ROCKET_GRAVITY*horizontal*horizontal+2*dy*speedSq);
  if(discriminant<0)return out.copy(directDir);
  const tanTheta=(speedSq-Math.sqrt(discriminant))/(ROCKET_GRAVITY*horizontal);
  const cosTheta=1/Math.sqrt(1+tanTheta*tanTheta);
  out.set(dx/horizontal*cosTheta,tanTheta*cosTheta,dz/horizontal*cosTheta);
  if(out.dot(directDir)<=0)return out.copy(directDir);
  return out.normalize();
}
function wpnStats(){return WEAPONS[playerWpn.cur];}
function setWeapon(name){
  if(!WEAPONS[name]||playerWpn.cur===name)return;
  playerWpn.cur=name;
  if(typeof updateGunVisual==='function')updateGunVisual();
  updateStatsUI();
}
function updateWeaponFire(dt){
  /* Carry fractional cooldown across ticks. Resetting it to ROF after every
     shot rounded the cannon down to the current display's frame cadence. */
  playerWpn.cooldown-=dt;
  if(!mouseHeld||!playerCanShoot()){
    playerWpn.cooldown=Math.max(0,playerWpn.cooldown);
    return;
  }
  let budget=8;
  while(playerWpn.cooldown<=1e-10&&budget-->0){
    if(!shoot())break;
  }
}

/* Keep the RPG powerful at the impact point without turning a near miss into
   a map-wide damage pulse. Self splash is tighter still and respects cover. */
const RPG_BLAST_RADIUS=3.4;
const RPG_SELF_DAMAGE_RADIUS=1.75;
const RPG_SELF_DAMAGE=36;

function distanceToBox(point,box){
  const dx=point.x<box.min.x?box.min.x-point.x:(point.x>box.max.x?point.x-box.max.x:0);
  const dy=point.y<box.min.y?box.min.y-point.y:(point.y>box.max.y?point.y-box.max.y:0);
  const dz=point.z<box.min.z?box.min.z-point.z:(point.z>box.max.z?point.z-box.max.z:0);
  return Math.hypot(dx,dy,dz);
}

const blastRayDir=V(),blastTarget=V(),blastPlayerTarget=V(),blastMarkNormal=V();
const blastClosestPoint=V(),blastCandidatePoint=V();
const blastWorldHits=[],blastBlockers=new Set(),actorBlastExposures=new Map();
function destructibleBlastTarget(dObj,point,out){
  if(!dObj||!dObj.fragmented||!dObj.fracturePrepared){
    dObj.worldBox.clampPoint(point,out);
    return out;
  }
  let bestSq=Infinity;
  const considerBox=box=>{
    if(!box)return;
    box.clampPoint(point,blastCandidatePoint);
    const dx=blastCandidatePoint.x-point.x,dy=blastCandidatePoint.y-point.y,
      dz=blastCandidatePoint.z-point.z,dsq=dx*dx+dy*dy+dz*dz;
    if(dsq<bestSq){bestSq=dsq;out.copy(blastCandidatePoint);}
  };
  const considerBody=body=>{
    if(!body||body.minX===undefined)return;
    blastCandidatePoint.set(
      Math.max(body.minX,Math.min(point.x,body.maxX)),
      Math.max(body.minY,Math.min(point.y,body.maxY)),
      Math.max(body.minZ,Math.min(point.z,body.maxZ))
    );
    const dx=blastCandidatePoint.x-point.x,dy=blastCandidatePoint.y-point.y,
      dz=blastCandidatePoint.z-point.z,dsq=dx*dx+dy*dy+dz*dz;
    if(dsq<bestSq){bestSq=dsq;out.copy(blastCandidatePoint);}
  };
  for(const c of dObj.cells||[]){
    const ud=c&&c.userData;
    if(!ud)continue;
    if(ud.fractureBox)considerBox(ud.fractureBox);
    else if(ud.released)considerBody(ud);
  }
  for(const extra of dObj.structuralExtras||[]){
    const mesh=extra&&extra.mesh,ud=mesh&&mesh.userData;
    if(!mesh||ud&&ud.released)continue;
    considerBox(ud&&ud.fractureBox);
  }
  if(bestSq===Infinity)dObj.worldBox.clampPoint(point,out);
  return out;
}
function destructibleBlastDistance(dObj,point){
  destructibleBlastTarget(dObj,point,blastClosestPoint);
  return blastClosestPoint.distanceTo(point);
}
function blastExposure(epicenter,dObj){
  destructibleBlastTarget(dObj,epicenter,blastTarget);
  blastRayDir.subVectors(blastTarget,epicenter);
  const distance=blastRayDir.length();
  if(distance<0.1)return 1;
  blastRayDir.multiplyScalar(1/distance);
  rc.set(epicenter,blastRayDir);rc.far=distance-0.06;rc.near=0.04;
  blastWorldHits.length=0;blastBlockers.clear();
  const hits=rc.intersectObjects(getCameraOccluderCandidates(
    epicenter,blastRayDir,distance),false,blastWorldHits);
  let blockers=0;
  for(const hit of hits){
    const object=hit.object,ud=object&&object.userData;
    /* Ignore the target's own intact root and its already-cooked cells. A
       different solid between the epicenter and the target is actual cover. */
    if(object===dObj.root||object===dObj.roof||object===dObj.trimTop||
       (ud&&ud.parent===dObj)||
       (ud&&ud.voxelStructure&&ud.voxelStructure.dObj===dObj)||
       (ud&&ud.structuralRoot===dObj.root)||object===ground)continue;
    if(blastBlockers.has(object))continue;
    blastBlockers.add(object);blockers++;
    if(blockers>=2)break;
  }
  return blockers?Math.pow(0.38,blockers):1;
}

function blastExposureToPlayer(epicenter){
  blastPlayerTarget.set(player.pos.x,player.pos.y+1.0,player.pos.z);
  return blastExposureToPoint(epicenter,blastPlayerTarget);
}
function blastExposureToPoint(epicenter,target){
  blastRayDir.subVectors(target,epicenter);
  const distance=blastRayDir.length();
  if(distance<0.1)return 1;
  blastRayDir.multiplyScalar(1/distance);
  /* Start just outside the impact point so a rocket embedded in a wall does
     not count that same wall twice before checking the player's cover. */
  const origin=blastTarget.copy(epicenter).addScaledVector(blastRayDir,0.015);
  rc.set(origin,blastRayDir);rc.far=Math.max(0.01,distance-0.03);rc.near=0;
  blastWorldHits.length=0;
  const hits=rc.intersectObjects(getCameraOccluderCandidates(
    origin,blastRayDir,rc.far),false,blastWorldHits);
  let blockers=0;
  for(const hit of hits){
    const object=hit.object;
    if(object===ground)continue;
    /* A moving/settled fracture cell is still real cover. Count the first
       solid barrier and stop; multiple translucent overlaps should not make
       the player completely immune. */
    blockers++;
    if(blockers>=1)break;
  }
  return blockers?0.22:1;
}

function fireRocket(start,dir){
  if(rockets.length>=MAX_ACTIVE_ROCKETS){
    const expired=rockets.shift();
    if(expired&&expired.mesh)scene.remove(expired.mesh);
  }
  const rocket=new THREE.Mesh(geoRocket,matRocket);
  rocket.castShadow=true;
  rocket.position.copy(start);
  rocket.quaternion.setFromUnitVectors(UP,dir);
  scene.add(rocket);
  rockets.push({
    mesh:rocket,pos:start.clone(),vel:dir.clone().multiplyScalar(ROCKET_SPEED),
    life:4.0,trailTimer:0,dir:dir.clone()
  });
}

function explode(epicenter,blastProfile){
  Sfx.explosion();
  const blast=blastProfile||WEAPONS.rpg.blast;
  /* Character damage and cover scale with the blast radius. */
  const R=RPG_BLAST_RADIUS*Math.max(0.5,(blast.radius||2.5)/2.5);
  /* Cover is sampled before this explosion removes it. The same rule applies
     to enemies and the player, including a wall destroyed by this very hit. */
  const playerExposure=blastExposureToPlayer(epicenter);
  actorBlastExposures.clear();
  for(const actors of [enemies,dummies])for(const actor of actors){
    if(!actor.alive||actor.pos.distanceToSquared(epicenter)>R*R)continue;
    blastPlayerTarget.copy(actor.pos);blastPlayerTarget.y+=1;
    actorBlastExposures.set(actor,blastExposureToPoint(epicenter,blastPlayerTarget));
  }
  /* A second blast can catch pieces still in the release queue; they are not
     magically immune just because their parent structure has already fractured. */
  for(const event of fractureQueue){
    const box=event.mesh.userData.fractureBox;
    const dist=box?distanceToBox(epicenter,box):Infinity;
    if(dist<=R){
      const falloff=1-dist/R;
      event.delay=0;
      event.directHit=true;
      event.epicenter=epicenter;
      event.blastForce=Math.max(event.blastForce,12*falloff);
    }
  }
  applyBlastToActiveDebris(epicenter,10);
  /* The voxel world handles the crater, scorching, fire, pressure impulse on
     every loose body, debris and the smoke column in one call. */
  voxelPhysics.explode(epicenter,blast);
  for(const d of destructibles){
    if(d.voxelManaged)continue;
    if(!d.alive&&!d.fragmented&&!d.fracturePrepared)continue;
    const dist=destructibleBlastDistance(d,epicenter);
    if(dist>R)continue;
    const exposedFalloff=(1-dist/R)*blastExposure(epicenter,d);
    if(!d.destroyed)d.hp-=exposedFalloff*90;
    if(!d.destroyed&&d.hp<=0)shatterBuilding(d,epicenter,10*exposedFalloff);
    else if(d.fragmented||exposedFalloff>0.3)fractureBuildingAt(d,epicenter,10*exposedFalloff,false);
  }
  for(const e of enemies){
    if(!e.alive)continue;
    const dist=V().subVectors(e.pos,epicenter).length();
    if(dist>R)continue;
    const exposure=actorBlastExposures.get(e)||0;
    const dmg=Math.round(120*(1-dist/R)*exposure);
    const blastForce=(11*(1-dist/R)+4)*exposure;
    const outcome=damageVoxelActorFromBlast(e,epicenter,dmg,blastForce);
    if(outcome.killed){
      kills++;
    }else{
      const to=V().subVectors(e.pos,epicenter).normalize();
      e.vel.addScaledVector(to,blastForce);
    }
  }
  for(const d of dummies){
    if(!d.alive)continue;
    const dist=d.pos.distanceTo(epicenter);if(dist>R)continue;
    const exposure=actorBlastExposures.get(d)||0;
    const dmg=Math.round(100*(1-dist/R)*exposure);
    const blastForce=(10*(1-dist/R)+3.5)*exposure;
    d.tilt=Math.min(1.5,d.tilt+0.8*(1-dist/R));
    damageVoxelActorFromBlast(d,epicenter,dmg,blastForce);
  }
  blastPlayerTarget.set(player.pos.x,player.pos.y+1.0,player.pos.z);
  const pDist=blastPlayerTarget.distanceTo(epicenter);
  if(pDist<RPG_SELF_DAMAGE_RADIUS){
    const dmg=Math.round(RPG_SELF_DAMAGE*(1-pDist/RPG_SELF_DAMAGE_RADIUS)*playerExposure);
    damagePlayer(dmg);
  }
  /* The voxel engine draws the fireball, smoke column and light flash. */
  camShake=Math.min(0.6,camShake+0.5);
}

// Three compiles lit materials for the number of lights in the scene.
// Include the muzzle flash in the loading frame so the first shot only
// changes uniforms, even when it hits a building and starts a collapse.
const muzzleLight=new THREE.PointLight(0xffc46a,0,14,2);
scene.add(muzzleLight);
function spawnMuzzle(start,dir){
  muzzleLight.position.copy(start).addScaledVector(dir,0.4);
  muzzleLight.intensity=3.5;
  muzzleLight.life=0.05;
  for(let i=0;i<3;i++){
    const f=makeParticleMesh(geoFire,'fire',0xffc46a);
    f.scale.setScalar(0.65+Math.random()*0.45);
    f.position.copy(start).addScaledVector(dir,0.35+Math.random()*0.3);
    f.userData.vel=V(rand(-0.6,0.6),rand(-0.4,0.8),rand(-0.6,0.6));
    f.userData.life=0.06+Math.random()*0.05;f.userData.lifeMax=f.userData.life;
    scene.add(f);
    addParticle(f);
  }
}
function spawnImpact(point,normal,color){
  for(let i=0;i<6;i++){
    const p=makeParticleMesh(geoImpact,'impact',color||0xffd9a0);
    p.scale.setScalar(0.7+Math.random()*0.65);
    p.position.copy(point);
    p.userData.vel=V(rand(-2,2),rand(0,2.5),rand(-2,2)).normalize().multiplyScalar(2+Math.random()*3);
    p.userData.life=0.25+Math.random()*0.2;p.userData.lifeMax=p.userData.life;
    scene.add(p);
    addParticle(p);
  }
}

const damageMarkAxis=V(0,0,1),damageMarkNormal=V();
function spawnStructuralMark(point,normal,size){
  damageMarkNormal.copy(normal||UP).normalize();
  const mark=makeParticleMesh(geoDamage,'mark',0x30261f);
  mark.position.copy(point).addScaledVector(damageMarkNormal,0.018);
  mark.quaternion.setFromUnitVectors(damageMarkAxis,damageMarkNormal);
  mark.scale.setScalar(Math.max(0.035,size||0.08));
  mark.userData.life=3.2+Math.random()*1.4;
  mark.userData.lifeMax=mark.userData.life;
  mark.userData.opacityScale=0.78;
  mark.userData.staticScale=true;
  scene.add(mark);
  addParticle(mark);
}

function structuralTargetForMesh(mesh){
  const ud=mesh&&mesh.userData;
  if(ud&&ud.voxelChunk&&ud.voxelChunk.st)return ud.voxelChunk.st.dObj;
  if(ud&&ud.voxelStructure)return ud.voxelStructure.dObj;
  if(ud&&ud.parent&&ud.parent.cells)return ud.parent;
  if(ud&&ud.structuralRoot){
    for(const d of destructibles)if(d.root===ud.structuralRoot)return d;
  }
  for(const d of destructibles)
    if(mesh===d.root||mesh===d.roof||mesh===d.trimTop)return d;
  return null;
}

const structuralLocalPoint=V(),structuralInverse=new THREE.Matrix4();
function structuralCellForPoint(dObj,point){
  if(!dObj||!dObj.cells||!dObj.cells.length)return null;
  const grid=dObj.grid;
  const root=dObj.root;
  const matrix=dObj.rootMatrix||(root&&root.matrixWorld);
  if(grid&&matrix){
    structuralInverse.copy(matrix).invert();
    structuralLocalPoint.copy(point).applyMatrix4(structuralInverse);
    const ix=Math.max(0,Math.min(grid.nx-1,Math.floor(
      (structuralLocalPoint.x-(grid.ox-dObj.size.x*0.5))/grid.cellW)));
    const iy=Math.max(0,Math.min(grid.ny-1,Math.floor(
      (structuralLocalPoint.y-(grid.oy-dObj.size.y*0.5))/grid.cellH)));
    const iz=Math.max(0,Math.min(grid.nz-1,Math.floor(
      (structuralLocalPoint.z-(grid.oz-dObj.size.z*0.5))/grid.cellD)));
    const cell=dObj.cellGrid&&dObj.cellGrid[ix]&&dObj.cellGrid[ix][iy]&&dObj.cellGrid[ix][iy][iz];
    if(cell&&!cell.userData.released)return cell;
  }
  let best=null,bestDist=Infinity;
  for(const cell of dObj.cells){
    if(cell.userData.released)continue;
    const dist=cell.userData.fractureBox?distanceToBox(point,cell.userData.fractureBox):cell.position.distanceToSquared(point);
    if(dist<bestDist){bestDist=dist;best=cell;}
  }
  return best;
}

function resolveStructuralExtraSupports(dObj,extra){
  if(!dObj||!extra||extra.supportCells)return extra;
  const mesh=extra.mesh,grid=dObj.grid,cellGrid=dObj.cellGrid;
  if(!mesh||!grid||!cellGrid){
    extra.supportCells=extra.cell?[extra.cell]:[];
    extra.requiredSupports=1;
    return extra;
  }
  const extraBox=box3Of(mesh);
  const extraCenterY=(extraBox.min.y+extraBox.max.y)*0.5;
  const overlapsXZ=(cell)=>{
    const box=cell.userData.fractureBox||box3Of(cell);
    return Math.min(extraBox.max.x,box.max.x)-Math.max(extraBox.min.x,box.min.x)>0.025&&
      Math.min(extraBox.max.z,box.max.z)-Math.max(extraBox.min.z,box.min.z)>0.025;
  };
  let supportRow=-1;
  if(extra.kind==='roof'||mesh===dObj.roof||mesh===dObj.trimTop){
    /* The roof and cap trim are supported by the top course, not by the one
       arbitrary cell nearest their center. */
    supportRow=grid.ny-1;
  }else{
    let bestScore=Infinity;
    for(let iy=0;iy<grid.ny;iy++){
      let count=0,centerY=0;
      for(let ix=0;ix<grid.nx;ix++)for(let iz=0;iz<grid.nz;iz++){
        const cell=cellGrid[ix][iy][iz];
        if(!cell||!overlapsXZ(cell))continue;
        const box=cell.userData.fractureBox||box3Of(cell);
        centerY+=(box.min.y+box.max.y)*0.5;count++;
      }
      if(!count)continue;
      centerY/=count;
      const score=Math.abs(centerY-extraCenterY)-Math.min(0.12,count*0.01);
      if(score<bestScore){bestScore=score;supportRow=iy;}
    }
  }
  if(supportRow<0)supportRow=Math.max(0,Math.min(grid.ny-1,grid.ny-1));
  const supports=[];
  for(let ix=0;ix<grid.nx;ix++)for(let iz=0;iz<grid.nz;iz++){
    const cell=cellGrid[ix][supportRow][iz];
    if(cell&&overlapsXZ(cell))supports.push(cell);
  }
  if(!supports.length&&extra.cell)supports.push(extra.cell);
  extra.supportCells=supports;
  extra.cell=supports[0]||extra.cell||null;
  /* A slab supported over a row can tolerate a local missing cell, but should
     release once most of its support line is gone. One-cell attachments keep
     the exact one-support behavior used by small trims and props. */
  extra.requiredSupports=Math.max(1,Math.min(supports.length,
    Math.ceil(supports.length*0.25)));
  return extra;
}

function voxelCellAt(dObj,x,y,z){
  const grid=dObj&&dObj.grid,cellGrid=dObj&&dObj.cellGrid;
  if(!grid||!cellGrid||x<0||x>=grid.nx||y<0||y>=grid.ny||z<0||z>=grid.nz)return null;
  return cellGrid[x][y][z];
}
function voxelCellIsLive(cell){
  const ud=cell&&cell.userData;
  return !!(ud&&!ud.released&&!ud.fractureQueued);
}
function voxelIndexForCell(dObj,cell){
  const grid=dObj&&dObj.grid,ud=cell&&cell.userData;
  if(!grid||!ud)return -1;
  return (ud.gridY*grid.nz+ud.gridZ)*grid.nx+ud.gridX;
}
function ensureVoxelSupportField(dObj){
  const grid=dObj&&dObj.grid;
  if(!grid)return null;
  const count=grid.nx*grid.ny*grid.nz;
  let field=dObj.voxelField;
  if(!field||field.count!==count){
    field={
      count,
      load:new Float32Array(count),
      inflight:new Float32Array(count),
      supportDistance:new Uint16Array(count),
      unstable:new Uint8Array(count),
      queue:new Int32Array(count)
    };
    dObj.voxelField=field;
  }
  return field;
}

/* The reference demo routes load through a support-distance field instead of
   polling a timed settle queue. Our authored fracture cells are the game's
   voxels, so apply the same rule to the existing structural grid: vertical
   support wins, side faces can carry a load when they have a shorter path to
   ground, and a disconnected or overloaded cell becomes a real fracture
   candidate. Nothing here changes a mesh or its shape. */
function solveVoxelSupportField(dObj){
  const grid=dObj&&dObj.grid,field=ensureVoxelSupportField(dObj);
  if(!grid||!field)return null;
  field.supportDistance.fill(VOXEL_SUPPORT_MAX_DISTANCE);
  field.load.fill(0);field.inflight.fill(0);field.unstable.fill(0);
  let qHead=0,qTail=0;
  const seed=(cell)=>{
    if(!voxelCellIsLive(cell))return;
    const index=voxelIndexForCell(dObj,cell);
    if(index<0||field.supportDistance[index]!==VOXEL_SUPPORT_MAX_DISTANCE)return;
    field.supportDistance[index]=0;
    field.queue[qTail++]=index;
  };
  for(const cell of dObj.cells){
    const ud=cell.userData;
    if(!voxelCellIsLive(cell))continue;
    if(ud.gridY===0||voxelCellIsLive(voxelCellAt(dObj,ud.gridX,ud.gridY-1,ud.gridZ)))seed(cell);
  }
  while(qHead<qTail){
    const index=field.queue[qHead++];
    const x=index%grid.nx,z=Math.floor(index/grid.nx)%grid.nz,y=Math.floor(index/(grid.nx*grid.nz));
    const nextDistance=Math.min(VOXEL_SUPPORT_MAX_DISTANCE-1,field.supportDistance[index]+1);
    const neighbours=[
      voxelCellAt(dObj,x-1,y,z),voxelCellAt(dObj,x+1,y,z),
      voxelCellAt(dObj,x,y,z-1),voxelCellAt(dObj,x,y,z+1)
    ];
    for(const next of neighbours){
      if(!voxelCellIsLive(next))continue;
      const nextIndex=voxelIndexForCell(dObj,next);
      if(field.supportDistance[nextIndex]!==VOXEL_SUPPORT_MAX_DISTANCE)continue;
      field.supportDistance[nextIndex]=nextDistance;
      field.queue[qTail++]=nextIndex;
    }
  }

  /* Two passes mirror the reference's inflight load propagation. A top course
     can hand load sideways before the lower course is evaluated, so keeping a
     second pass avoids making the answer depend on x/z iteration order. */
  for(let pass=0;pass<VOXEL_SUPPORT_PASSES;pass++){
    for(let y=grid.ny-1;y>=0;y--)for(let x=0;x<grid.nx;x++)for(let z=0;z<grid.nz;z++){
      const cell=voxelCellAt(dObj,x,y,z);
      if(!voxelCellIsLive(cell))continue;
      const index=voxelIndexForCell(dObj,cell);
      const load=1+field.inflight[index];
      field.inflight[index]=0;
      if(pass===VOXEL_SUPPORT_PASSES-1)field.load[index]=load;
      if(y===0)continue;
      const below=voxelCellAt(dObj,x,y-1,z);
      const belowIndex=voxelIndexForCell(dObj,below);
      if(voxelCellIsLive(below)&&field.supportDistance[belowIndex]!==VOXEL_SUPPORT_MAX_DISTANCE){
        field.inflight[belowIndex]+=load;
        continue;
      }
      const distance=field.supportDistance[index];
      const side=[];
      for(const next of [
        voxelCellAt(dObj,x-1,y,z),voxelCellAt(dObj,x+1,y,z),
        voxelCellAt(dObj,x,y,z-1),voxelCellAt(dObj,x,y,z+1)
      ]){
        if(!voxelCellIsLive(next))continue;
        const nextIndex=voxelIndexForCell(dObj,next);
        if(field.supportDistance[nextIndex]<distance)side.push(nextIndex);
      }
      if(!side.length){
        field.unstable[index]=1;
        continue;
      }
      const share=load/side.length+VOXEL_SUPPORT_PREMIUM*Math.min(distance,8);
      for(const nextIndex of side)field.inflight[nextIndex]+=share;
    }
  }
  const materialScale=dObj.fractureKind==='glass'?0.72:
    (dObj.fractureKind==='wood'?0.86:1);
  const capacity=VOXEL_CRUSH_LOAD*(1+grid.ny*0.18)*materialScale;
  for(const cell of dObj.cells){
    const ud=cell.userData,index=voxelIndexForCell(dObj,cell);
    if(!voxelCellIsLive(cell)){
      ud.voxelLoad=0;ud.voxelSupportDistance=VOXEL_SUPPORT_MAX_DISTANCE;ud.voxelUnstable=false;
      continue;
    }
    const supported=field.supportDistance[index]!==VOXEL_SUPPORT_MAX_DISTANCE;
    const overloaded=field.load[index]>capacity&&ud.gridY>0;
    const overhang=field.load[index]>VOXEL_OVERHANG_LOAD&&ud.gridY>0&&!supported;
    ud.voxelLoad=field.load[index];
    ud.voxelSupportDistance=field.supportDistance[index];
    ud.voxelUnstable=!!(field.unstable[index]||overloaded||overhang);
    if(ud.voxelUnstable)field.unstable[index]=1;
  }
  dObj.voxelFieldRevision=(dObj.voxelFieldRevision||0)+1;
  return field;
}

/* Rounds bore into whatever voxel body they hit, static or falling. */
const burstPoint=V();
function damageVoxelFromBullet(mesh,point,dir,w){
  const body=voxelPhysics.bodyForMesh(mesh);
  if(!body)return false;
  const tool=w.voxel||{power:0.3,radius:0.08,length:0.35,maxVoxels:3,impulse:35};
  let removed=voxelPhysics.bore(body,point,dir,tool);
  if(w.burst){
    burstPoint.copy(point).addScaledVector(dir,0.12);
    removed+=voxelPhysics.explode(burstPoint,Object.assign({effects:false,debrisBudget:14,dust:2},w.burst));
    for(let i=0;i<2;i++)voxelPhysics.emitFlame(point.x,point.y,point.z,0.35+Math.random()*0.25);
  }
  if(removed)spawnDebrisDust(point,Math.min(1,0.3+removed*0.04));
  return removed>0;
}
function damageStructureFromBullet(dObj,mesh,point,dir,w,normal){
  if(!dObj||(!dObj.voxelManaged&&!dObj.alive&&!dObj.fragmented))return;
  if(dObj.voxelManaged){
    damageVoxelFromBullet(mesh,point,dir,w);
    return;
  }
  /* Small arms chip the facade; they do not convert the whole building into a
     grid on the first hit. Repeated fire accumulates structural damage, while
     a shotgun concentrates enough force to matter locally. */
  const damage=w.structureDamage!==undefined?w.structureDamage:
    (w.name==='SHOTGUN'?3.0:(w.name==='RIFLE'?1.8:0.55));
  dObj.hp-=damage;
  spawnStructuralMark(point,normal,Math.min(0.16,0.045+damage*0.012));
  const ud=mesh&&mesh.userData;
  const cell=ud&&ud.parent===dObj&&ud.cellRef&&!ud.cellRef.userData.released
    ?ud.cellRef:(ud&&ud.kind==='cell'&&ud.parent===dObj&&!ud.released
      ?mesh:structuralCellForPoint(dObj,point));
  let localBreak=false;
  if(cell){
    const cellDamage=w.cellDamage!==undefined?w.cellDamage:
      (w.name==='SHOTGUN'?3.0:(w.name==='RIFLE'?1.8:0.55));
    const materialResistance=dObj.fractureKind==='glass'?0.62:
      (dObj.fractureKind==='wood'?0.84:1);
    const baseThreshold=w.cellThreshold!==undefined?w.cellThreshold:
      (w.name==='SHOTGUN'?9.0:(w.name==='RIFLE'?10.8:16.5));
    const threshold=baseThreshold*
      materialResistance;
    cell.userData.impactDamage=(cell.userData.impactDamage||0)+cellDamage;
    if(cell.userData.impactDamage>=threshold){
      cell.userData.impactDamage=0;
      materializeFracture(dObj);
      localBreak=queueFractureCell(dObj,cell,point,
        Math.min(5,1.4+cellDamage*0.65),true,false);
    }
  }
  if(ud&&ud.kind==='cell'&&ud.released){
    const body=ud;
    const debrisKick=w.debrisKick!==undefined?w.debrisKick:
      (w.name==='SHOTGUN'?1.35:(w.name==='RIFLE'?0.55:0.2));
    const kick=debrisKick/Math.max(0.25,body.mass||1);
    body.vel.addScaledVector(dir,kick);
    body.angVel.y+=kick*0.7;
    body.sleeping=false;
  }
  if(localBreak){
    spawnDebrisDust(point,Math.min(1,0.34+damage*0.12));
  }
  if(!dObj.destroyed&&dObj.hp<=0)
    shatterBuilding(dObj,point,Math.min(8,1.4+damage*0.55));
}

function damageStructureFromImpact(dObj,mesh,point,strength,normal){
  if(!dObj||(!dObj.voxelManaged&&!dObj.alive&&!dObj.fragmented)||strength<0.5)return false;
  if(dObj.voxelManaged){
    const meshData=mesh&&mesh.userData;
    if(meshData&&meshData.voxelChunk)
      return voxelPhysics.damageChunk(mesh,normal||UP,Math.min(6,strength*0.2),point);
    return voxelPhysics.damageAt(dObj.voxelStructure,point,
      Math.min(1.2,strength*0.13),normal||UP);
  }
  const ud=mesh&&mesh.userData;
  const cell=ud&&ud.parent===dObj&&ud.cellRef&&!ud.cellRef.userData.released
    ?ud.cellRef:(ud&&ud.kind==='cell'&&ud.parent===dObj&&!ud.released
      ?mesh:structuralCellForPoint(dObj,point));
  if(!cell)return false;
  /* A falling slab transfers a bounded amount of local energy to the wall. It
     can punch the cell it actually hits, but it does not turn a single impact
     into a radial explosion or launch the whole structure. */
  const materialKind=dObj.fractureKind||'masonry';
  const globalDamageScale=materialKind==='glass'?0.46:
    (materialKind==='wood'?0.38:0.31);
  const globalDamage=Math.min(4.5,strength*globalDamageScale);
  if(!dObj.destroyed)dObj.hp-=globalDamage;
  cell.userData.impactDamage=(cell.userData.impactDamage||0)+strength;
  structuralImpactMarkNormal.copy(normal||UP).negate();
  spawnStructuralMark(point,structuralImpactMarkNormal,Math.min(0.22,0.055+strength*0.009));
  /* A contact load breaks brittle glass before a masonry course, while wood
     yields in between. This is a material failure threshold, not a timed
     release: the fragment still enters the same rigid solver only after the
     accumulated impact energy crosses it. */
  const impactThreshold=materialKind==='glass'?4.6:
    (materialKind==='wood'?6.4:(materialKind==='roof'?5.8:8.2));
  if(cell.userData.impactDamage<impactThreshold){
    if(!dObj.destroyed&&dObj.hp<=0)shatterBuilding(dObj,point,Math.min(8,1.2+strength*0.24));
    return false;
  }
  cell.userData.impactDamage=0;
  materializeFracture(dObj);
  const broke=queueFractureCell(dObj,cell,point,Math.min(5,0.8+strength*0.3),true,false);
  if(broke){
    spawnDebrisDust(point,Math.min(1,0.3+strength*0.035));
  }
  if(!dObj.destroyed&&dObj.hp<=0)shatterBuilding(dObj,point,Math.min(8,1.2+strength*0.24));
  return broke;
}

function queueStructuralImpact(dObj,mesh,point,strength,normal){
  structuralImpactEvents.push({
    dObj,mesh,point:point.clone(),strength,
    normal:(normal||UP).clone()
  });
}

function flushStructuralImpactEvents(){
  for(const event of structuralImpactEvents)
    damageStructureFromImpact(event.dObj,event.mesh,event.point,event.strength,event.normal);
  structuralImpactEvents.length=0;
}

function spawnDebrisDust(point,intensity){
  const count=intensity>0.75?2:1;
  for(let i=0;i<count;i++){
    const p=makeParticleMesh(geoSmoke,'smoke',0x776d61);
    p.scale.setScalar((1.8+Math.random()*1.4)*intensity);
    p.userData.baseScale=p.scale.x;
    p.position.set(point.x+rand(-0.16,0.16),Math.max(0.04,point.y+0.04),point.z+rand(-0.16,0.16));
    p.userData.vel=V(rand(-0.65,0.65)*intensity,0.45+Math.random()*0.8*intensity,rand(-0.65,0.65)*intensity);
    p.userData.life=0.55+Math.random()*0.3;
    p.userData.lifeMax=p.userData.life;
    p.userData.opacityScale=0.34;
    scene.add(p);
    addParticle(p);
  }
}

function playerCanShoot(){
  /* Traversal owns both hands and the weapon rig. Keep every firing path
     disabled through wall attachment, transfers, hanging, the vault arc, and
     the short landing pose; ordinary airborne ground-mode combat is allowed. */
  return player.mode==='ground'&&player.vaultRecovery<=0;
}

/* ---------------------------------------------------------------------
   Demolition charges: stuck to a voxel body at a local point, so charges on
   falling sections ride along. Losing the host voxel sets them off. */
const MAX_CHARGES=32,CHARGE_REACH=7;
const charges=[];
const chargeGeometry=new THREE.BoxGeometry(0.26,0.16,0.09);
const chargeMaterial=new THREE.MeshLambertMaterial({color:0xc9b98a});
const chargeLedGeometry=new THREE.BoxGeometry(0.05,0.05,0.03);
const chargeLedMaterial=new THREE.MeshBasicMaterial({color:0xff2a1a});
const chargePoint=V(),chargeNormal=V(),chargeLocal=V();
let chargeClock=0,chargeSequence=null;
function plantCharge(){
  const start=shotStart.set(player.pos.x,player.pos.y+1.45,player.pos.z);
  const dir=resolveCursorShot(start,shotBaseDir);
  rc.set(start,dir);rc.far=CHARGE_REACH;rc.near=0;
  const hits=rc.intersectObjects(collectShotTargets(start,dir,CHARGE_REACH),false);
  const hit=hits.find(h=>voxelPhysics.bodyForMesh(h.object));
  if(!hit){flashHint('NO SURFACE IN REACH');return false;}
  if(charges.length>=MAX_CHARGES){flashHint('CHARGE LIMIT · F TO DETONATE');return false;}
  const body=voxelPhysics.bodyForMesh(hit.object);
  wn(hit,hit.object,chargeNormal);
  chargePoint.copy(hit.point).addScaledVector(chargeNormal,0.045);
  const mesh=new THREE.Mesh(chargeGeometry,chargeMaterial);
  const led=new THREE.Mesh(chargeLedGeometry,chargeLedMaterial);led.position.set(0.07,0.03,0.05);
  mesh.add(led);mesh.castShadow=true;scene.add(mesh);
  const local=voxelPhysics.toBodyLocal(body,chargePoint,V());
  const localNormal=voxelPhysics.toBodyLocalDirection(body,chargeNormal,V());
  charges.push({body,local,localNormal,mesh,led,phase:Math.random()*6.28});
  Sfx.pickup();
  updateChargePose(charges[charges.length-1]);
  updateStatsUI();
  return true;
}
const chargeUp=V(0,0,1);
function updateChargePose(c){
  voxelPhysics.fromBodyLocal(c.body,c.local,c.mesh.position);
  voxelPhysics.fromBodyLocalDirection(c.body,c.localNormal,chargeNormal);
  c.mesh.quaternion.setFromUnitVectors(chargeUp,chargeNormal);
}
function detonateCharges(){
  if(!charges.length||chargeSequence)return false;
  chargeSequence={next:0,delay:0};
  return true;
}
function detonateCharge(c){
  scene.remove(c.mesh);
  chargePoint.copy(c.mesh.position);
  voxelPhysics.fromBodyLocalDirection(c.body,c.localNormal,chargeNormal);
  /* Cut into the surface the charge is stuck to. */
  chargePoint.addScaledVector(chargeNormal,-0.18);
  explode(chargePoint.clone(),WEAPONS.charge.blast);
}
function updateCharges(dt){
  chargeClock+=dt;
  for(let i=charges.length-1;i>=0;i--){
    const c=charges[i];
    if(!voxelPhysics.isBodyAlive(c.body)||!voxelPhysics.solidNearLocal(c.body,c.local,0.3)){
      /* Its host broke away under it: sympathetic detonation. */
      charges.splice(i,1);detonateCharge(c);updateStatsUI();continue;
    }
    updateChargePose(c);
    c.led.visible=Math.sin(chargeClock*(chargeSequence?30:6)+c.phase)>0;
  }
  if(chargeSequence){
    chargeSequence.delay-=dt;
    while(chargeSequence&&chargeSequence.delay<=0){
      const c=charges.shift();
      if(!c){chargeSequence=null;break;}
      detonateCharge(c);
      chargeSequence.delay+=0.06;
      if(!charges.length)chargeSequence=null;
    }
    updateStatsUI();
  }
}

function shoot(){
  if(!playerCanShoot())return false;
  const w=wpnStats();
  if(playerWpn.cooldown>1e-10)return false;
  if(w.plant){playerWpn.cooldown+=w.rof;return plantCharge();}
  playerWpn.cooldown+=w.rof;
  playerWpn.shotSerial++;
  const recoil=weaponRecoilProfiles[w.name]||weaponRecoilProfiles.RPG;
  weaponRecoilKick=Math.min(1.35,weaponRecoilKick+recoil.load);
  weaponRecoilPitch=Math.min(0.3,weaponRecoilPitch+recoil.pitch);
  weaponRecoilRoll=Math.max(-0.14,Math.min(0.14,
    weaponRecoilRoll+(Math.random()-0.5)*recoil.roll));
  if(weaponShotSounds[w.name])weaponShotSounds[w.name]();
  /* Fire from the rendered muzzle so the projectile, flash, and weapon stay aligned. */
  const start=shotStart.fromArray(weaponMuzzlePoints[playerWpn.cur]||weaponMuzzlePoints.rpg);
  guy.updateMatrixWorld(true);
  gunGroup.localToWorld(start);
  resolveMuzzleObstruction(start);
  const camDir=resolveCursorShot(start,shotBaseDir);
  if(w.projectile==='rocket'){
    const dir=solveRocketLaunch(start,shotAimPoint,camDir,rocketLaunchDir);
    spawnMuzzle(start,dir);
    fireRocket(start,dir);
    updateStatsUI();
    return true;
  }
  spawnMuzzle(start,camDir);
  const pellets=w.pellets||1;
  for(let p=0;p<pellets;p++){
    /* Keep one shotgun pellet exactly on the reticle; the remaining pellets
       describe the cone around it. Pistol and rifle rounds are fully centred. */
    const spreadAmount=pellets>1&&p===0?0:w.spread;
    const dir=spreadShotDirection(camDir,spreadAmount,shotRayDir);
    rc.set(start,dir);rc.far=SHOT_MAX_DISTANCE;rc.near=0;
    const targets=collectShotTargets(start,dir,SHOT_MAX_DISTANCE);
    shotWorldHits.length=0;
    const hits=rc.intersectObjects(targets,false,shotWorldHits);
    const end=shotEnd.copy(start).addScaledVector(dir,SHOT_MAX_DISTANCE);
    let hitTarget=null,hitKind=null,hitObject=null,structuralTarget=null;
    if(hits.length){
      end.copy(hits[0].point);
      const obj=hits[0].object;
      hitObject=obj;
      for(const e of enemies){
        if(e.alive&&actorContainsMesh(e,obj)){hitTarget=e;hitKind='enemy';break;}
      }
      if(!hitTarget){
        for(const d of dummies){
          if(d.alive&&actorContainsMesh(d,obj)){hitTarget=d;hitKind='dummy';break;}
        }
      }
      if(!hitTarget)structuralTarget=structuralTargetForMesh(obj);
    }
    const v3=shotVector.subVectors(end,start);
    const len=v3.length();
    if(len<0.05)continue;
    const mid=shotMid.copy(start).addScaledVector(v3,0.5);
    const tracer=acquireBulletEffect('tracer');
    const tracerScale=w.tracerScale||1;
    tracer.scale.set(tracerScale,Math.max(0.001,len),tracerScale);
    tracer.position.copy(mid);
    tracer.quaternion.setFromUnitVectors(UP,shotAxis.copy(v3).normalize());
    scene.add(tracer);
    bulletLines.push({line:tracer,life:0.45,lifeMax:0.45});
    const spark=acquireBulletEffect('spark');
    spark.position.copy(end);
    scene.add(spark);
    bulletLines.push({line:spark,life:0.28,lifeMax:0.28});
    if(hits.length&&hits[0].face){
      const inrm=wn(hits[0],hits[0].object,worldNormalScratch);
      spawnImpact(end,inrm,w.impactColor);
    }
    if(hitTarget&&hitKind==='enemy'){
      Sfx.hit();
      showMarker();
      const impactForce=w.impactForce!==undefined?w.impactForce:
        (w.name==='SHOTGUN'?4.2:(w.name==='RIFLE'?2.7:2.2));
      const outcome=damageVoxelActor(hitTarget,hitObject,end,dir,w.dmg,impactForce);
      if(outcome.killed){
        Sfx.kill();
        makePickup('health',hitTarget.pos.x,hitTarget.pos.z,hitTarget.pos.y);
        kills++;
      }
    }else if(hitTarget&&hitKind==='dummy'){
      Sfx.hit();
      showMarker();
      hitTarget.tilt=Math.min(1.5,hitTarget.tilt+0.4);
      const impactForce=w.impactForce!==undefined?w.impactForce:
        (w.name==='SHOTGUN'?4:(w.name==='RIFLE'?2.5:2));
      damageVoxelActor(hitTarget,hitObject,end,dir,w.dmg,impactForce);
    }else if(hitObject&&voxelPhysics.bodyForMesh(hitObject)){
      damageVoxelFromBullet(hitObject,end,dir,w);
    }else if(structuralTarget){
      damageStructureFromBullet(structuralTarget,hits[0].object,end,dir,w,
        hits[0].face?wn(hits[0],hits[0].object,worldNormalScratch):UP);
    }
  }
  updateStatsUI();
  return true;
}
