/* Frame orchestration, profiling, and startup. Loaded in order from index.html. */
function simulate(dt){
  player.cool=Math.max(0,player.cool-dt);
  player.grace=Math.max(0,player.grace-dt);
  player.jumpGrace=Math.max(0,player.jumpGrace-dt);
  player.jumpBuffer=Math.max(0,player.jumpBuffer-dt);
  player.climbBuffer=Math.max(0,player.climbBuffer-dt);
  player.vaultRecovery=Math.max(0,player.vaultRecovery-dt);
  player.respawnShield=Math.max(0,player.respawnShield-dt);
  if(!(keys.ShiftLeft||keys.ShiftRight))player.climbBuffer=0;
  if(player.mode==='ground'&&player.grace<=0&&player.hold>=0){
    player.hold=-1;
    player.moveFrom=-1;
    player.moveTo=-1;
  }
  landingKick*=Math.exp(-dt*7.5);
  /* Recoil has its own damped tail so the trigger cadence never dictates the
     pose. The heavier impulse settles more slowly, while roll is allowed to
     self-correct quickly so aim does not wander after a burst. */
  weaponRecoilKick*=Math.exp(-dt*8.5);
  weaponRecoilPitch*=Math.exp(-dt*9.5);
  weaponRecoilRoll*=Math.exp(-dt*11);
  updateWeaponFire(dt);
  updateCharges(dt);
  updateVehicles(dt);
  moveFwd.set(-Math.sin(camYaw),0,-Math.cos(camYaw));
  moveRight.set(-moveFwd.z,0,moveFwd.x);
  const ix=(keys.KeyD?1:0)-(keys.KeyA?1:0);
  const iz=(keys.KeyW?1:0)-(keys.KeyS?1:0);
  moveDir.set(moveFwd.x*iz+moveRight.x*ix,0,moveFwd.z*iz+moveRight.z*ix);
  if(moveDir.lengthSq()>0){moveDir.normalize();movementInputSampled=true;}
  else if(performance.now()<movementIntentUntil)moveDir.copy(movementIntentDir);

  if(player.mode==='ground')groundStep(dt,moveDir);
  else if(player.mode==='attach'||player.mode==='move')moveStep(dt);
  else if(player.mode==='hang')hangStep(dt);
  else if(player.mode==='vault')vaultStep(dt);
  if(player.mode!=='ground'){
    sprinting=false;
  }

  updateEnemies(dt);
  updateEnemyBullets(dt);
  updateRockets(dt);
  voxelPhysics.update(dt,true);
  updateChunks(dt,true);
  syncVehicleDriver();
  updateDummies(dt);
  updatePickups(dt);
}

let simulationAccumulator=0,simulationTicks=0;
const previousPlayerPosition=player.pos.clone(),presentedPlayerPosition=V();
let previousPlayerMode=player.mode;
function resetSimulationClock(){
  simulationAccumulator=0;
  previousPlayerPosition.copy(player.pos);
  previousPlayerMode=player.mode;
}
function update(dt){
  if(!Number.isFinite(dt)||dt<=0)return;
  const elapsed=Math.min(dt,SIMULATION_STEP*SIMULATION_MAX_STEPS);
  simulationAccumulator+=elapsed;
  const frameStart=performance.now();
  const simulationDeadline=frameStart+SIMULATION_CPU_BUDGET_MS;
  let steps=0;
  while(simulationAccumulator+1e-10>=SIMULATION_STEP&&steps<SIMULATION_MAX_STEPS){
    previousPlayerPosition.copy(player.pos);
    previousPlayerMode=player.mode;
    simulate(SIMULATION_STEP);
    simulationAccumulator=Math.max(0,simulationAccumulator-SIMULATION_STEP);
    steps++;simulationTicks++;
    /* A collapse must not turn one expensive tick into twelve before showing
       the next frame. Always finish each fixed tick, then yield presentation
       after the CPU budget. Discard overdue whole ticks so overload cannot
       bank a burst of movement/fire or keep stalling after the rubble rests. */
    if(simulationAccumulator+1e-10>=SIMULATION_STEP&&performance.now()>=simulationDeadline){
      const overdue=Math.floor((simulationAccumulator+1e-10)/SIMULATION_STEP);
      simulationAccumulator=Math.max(0,simulationAccumulator-overdue*SIMULATION_STEP);
      break;
    }
  }
  voxelPhysics.syncVisuals(frameStart);
  updateHint(elapsed);
  /* Interpolate only presentation. Collision always reads the current fixed
     state, and a respawn or traversal transition never interpolates through a
     wall. Keeping camera and rig together also preserves muzzle alignment. */
  presentedPlayerPosition.copy(player.pos);
  if(previousPlayerMode===player.mode&&previousPlayerPosition.distanceToSquared(player.pos)<4)
    player.pos.lerpVectors(previousPlayerPosition,presentedPlayerPosition,
      Math.min(1,simulationAccumulator/SIMULATION_STEP));
  updateCam(elapsed);
  updateGuy(elapsed);
  player.pos.copy(presentedPlayerPosition);
  if(chunks.length||settledFragments.length)updateDebrisVisualBudget();
  updateExplosions(elapsed);
  updateParticles(elapsed);
  updateBulletLines(elapsed);
  syncEnemyBulletVisuals(Math.min(1,simulationAccumulator/SIMULATION_STEP));
  updateHitUI(elapsed);
  updateMarker(elapsed);
  flushDeferredGeometryDisposals();
  gameTime=performance.now()-tickStart;
}

const PROFILE=new URLSearchParams(location.search).has('profile');
let tickStart=0,gameTime=0,renderTime=0,profileNext=0;

const performanceHud=document.getElementById('perf');
const fpsValue=document.getElementById('fps-value');
const frameTimeValue=document.getElementById('frametime-value');
const frameTimeGraph=document.getElementById('frametime-graph');
const FRAME_TIME_SAMPLE_COUNT=120;
const FRAME_TIME_GRAPH_MAX_MS=50;
const frameTimeSamples=new Float32Array(FRAME_TIME_SAMPLE_COUNT);
frameTimeSamples.fill(1000/60);
let frameTimeCursor=0,performanceWindowMs=0,performanceWindowFrames=0;
let performanceGraphNext=0;

function drawFrameTimeGraph(){
  if(!frameTimeGraph||typeof frameTimeGraph.setAttribute!=='function')return;
  const points=new Array(FRAME_TIME_SAMPLE_COUNT);
  for(let i=0;i<FRAME_TIME_SAMPLE_COUNT;i++){
    const sample=frameTimeSamples[(frameTimeCursor+i)%FRAME_TIME_SAMPLE_COUNT];
    const x=i*184/(FRAME_TIME_SAMPLE_COUNT-1);
    const y=46-Math.min(FRAME_TIME_GRAPH_MAX_MS,Math.max(0,sample))*44/
      FRAME_TIME_GRAPH_MAX_MS;
    points[i]=x.toFixed(1)+','+y.toFixed(1);
  }
  frameTimeGraph.setAttribute('points',points.join(' '));
}

function resetPerformanceHud(now){
  performanceWindowMs=0;
  performanceWindowFrames=0;
  performanceGraphNext=now;
  frameTimeCursor=0;
  frameTimeSamples.fill(1000/60);
  if(performanceHud)performanceHud.className='good';
  if(fpsValue)fpsValue.textContent='… FPS';
  if(frameTimeValue)frameTimeValue.textContent='… ms';
  drawFrameTimeGraph();
}

function pausePerformanceHud(){
  if(performanceHud)performanceHud.className='paused';
  if(fpsValue)fpsValue.textContent='PAUSED';
  if(frameTimeValue)frameTimeValue.textContent='— ms';
}

function updatePerformanceHud(frameMs,now){
  /* Keep the real requestAnimationFrame interval rather than the simulation's
     50 ms safety cap, so stalls remain visible instead of being flattened. */
  const sample=Math.max(0.01,frameMs);
  frameTimeSamples[frameTimeCursor]=sample;
  frameTimeCursor=(frameTimeCursor+1)%FRAME_TIME_SAMPLE_COUNT;
  performanceWindowMs+=sample;
  performanceWindowFrames++;
  if(now>=performanceGraphNext){
    drawFrameTimeGraph();
    performanceGraphNext=now+1000/30;
  }
  if(performanceWindowMs<250)return;
  const averageMs=performanceWindowMs/performanceWindowFrames;
  const fps=1000/averageMs;
  if(fpsValue)fpsValue.textContent=Math.round(fps)+' FPS';
  if(frameTimeValue)frameTimeValue.textContent=averageMs.toFixed(1)+' ms';
  if(performanceHud)
    performanceHud.className=averageMs<=18.5?'good':(averageMs<=34?'warn':'bad');
  performanceWindowMs=0;
  performanceWindowFrames=0;
}

// Cull only when the entire bounding sphere swept along the sunlight
// misses the view. A shadow from behind the camera can still be visible.
const renderFrustum=new THREE.Frustum(),viewProjection=new THREE.Matrix4();
const sunlight=V(),hiddenForRender=[];
// All casters share the same light direction and camera planes. Test
// the camera sphere and its padded shadow sweep in one pass.
const lightSlopes=new Float64Array(6);
const CASTER_HIDDEN=0,CASTER_SHADOW=1,CASTER_VISIBLE=2;
function casterVisibility(center,radius,padding,range){
  const planes=renderFrustum.planes;
  let near=0,far=range,visibility=CASTER_VISIBLE;
  for(let i=0;i<6;i++){
    const distance=planes[i].distanceToPoint(center);
    if(distance< -radius)visibility=CASTER_SHADOW;
    const d=distance+(radius+padding),slope=lightSlopes[i];
    if(slope>0)near=Math.max(near,-d/slope);
    else if(slope<0)far=Math.min(far,-d/slope);
    else if(d<0)return CASTER_HIDDEN;
    if(near>far)return CASTER_HIDDEN;
  }
  return visibility;
}
// Three normally walks the entire graph before onBeforeRender. Prepare
// visibility first, then update visible branches once, before either pass.
const voxelDraws=createVoxelDraws(renderer,scene);
if(voxelDraws){
  voxelDraws.addActors([...enemies,...dummies]);
  voxelDraws.addRig(guy);
  voxelDraws.addRig(...pickups.map(p=>p.group));
  for(const v of vehicles){
    if(v.spec.military)voxelDraws.addVehicle(v.mesh);
    else voxelDraws.addRig(v.mesh);
  }
}
// Cache only the world-space data shared by both passes. Camera and sun
// culling still run every frame. A newly split chunk can carry its old mesh
// into a different body, and a remesh can reuse the same geometry object.
function prepareVoxelPose(root,body){
  const inner=body.inner;
  if(body.isStatic)return; // The static grid and its offset never move.
  const pose=body.drawPose||(body.drawPose={position:V(),offset:V(),q:new THREE.Quaternion(),revision:0});
  if(pose.revision&&!inner.matrixWorldNeedsUpdate&&pose.position.equals(root.position)&&
     pose.q.equals(root.quaternion)&&pose.offset.equals(inner.position))return;
  root.updateWorldMatrix(false,false);
  inner.updateWorldMatrix(false,false);
  inner.matrixWorldNeedsUpdate=false;
  pose.position.copy(root.position);pose.q.copy(root.quaternion);pose.offset.copy(inner.position);
  pose.revision++;
}
function prepareVoxelSurface(mesh,body){
  const geometry=mesh.geometry,version=geometry.index.version;
  const revision=body.isStatic?0:body.drawPose.revision;
  const cached=mesh.userData;
  if(cached.grid===body.id&&cached.revision===revision&&
      cached.geometryId===geometry.id&&cached.version===version&&
      (!mesh.castShadow||cached.sphere))return cached.sphere;
  mesh.matrixWorld.copy(body.inner.matrixWorld);
  cached.grid=body.id;cached.revision=revision;
  cached.geometryId=geometry.id;cached.version=version;
  if(!mesh.castShadow){cached.sphere=null;return;}
  const sphere=cached.sphere||(cached.sphere=new THREE.Sphere());
  return sphere.copy(geometry.boundingSphere).applyMatrix4(mesh.matrixWorld);
}
const voxelRoots=[];
scene.autoUpdate=false;
scene.onBeforeRender=(renderer,world,view)=>{
  renderFrustum.setFromProjectionMatrix(viewProjection.multiplyMatrices(view.projectionMatrix,view.matrixWorldInverse));
  sunlight.subVectors(sun.target.position,sun.position).normalize();
  for(let i=0;i<6;i++)lightSlopes[i]=renderFrustum.planes[i].normal.dot(sunlight);
  const range=renderer.shadowMap.enabled?sun.shadow.camera.far:0;
  const padding=2*(sun.shadow.camera.right-sun.shadow.camera.left)/sun.shadow.mapSize.x;
  for(const v of vehicles){
    // A full vehicle length from the centre encloses all moving parts
    // including rotors and the extended barrel. Pad for the PCF filter.
    const radius=v.spec.length+1;
    if(!v.mesh.visible||casterVisibility(v.mesh.position,radius,0,range))continue;
    hiddenForRender.push(v.mesh);
    v.mesh.visible=false;
  }
  if(voxelPhysics.prepareDraws)voxelPhysics.prepareDraws();
  for(const root of world.children){
    if(!root.visible)continue;
    const body=root.userData.voxelBody;
    if(!body){
      const vehicle=root.userData.vehicleState;
      const nodes=vehicle&&vehicle.equipment&&vehicle.equipment.drawNodes;
      if(nodes){
        root.updateWorldMatrix(false,false);
        for(const node of nodes)node.updateWorldMatrix(false,false);
      }else root.updateMatrixWorld();
      continue;
    }
    // Every chunk has an identity local transform. Its parent contains
    // the lattice scale and origin shared by all surfaces on the body.
    prepareVoxelPose(root,body);
    voxelRoots.push(root);
    for(const mesh of body.inner.children){
      if(!mesh.visible)continue;
      const casterSphere=prepareVoxelSurface(mesh,body);
      if(!mesh.castShadow)continue;
      // Include a two-texel PCF footprint on the directional shadow map.
      const visibility=casterVisibility(casterSphere.center,casterSphere.radius,padding,range);
      if(visibility!==CASTER_HIDDEN){
        if(voxelDraws)voxelDraws.consider(mesh,visibility===CASTER_VISIBLE,casterSphere);
        continue;
      }
      hiddenForRender.push(mesh);mesh.visible=false;
    }
  }
  if(voxelDraws)voxelDraws.submit(view,sun,range>0,hiddenForRender,renderFrustum);
  // Skip the invisible ray proxy, group and all original surfaces when
  // every draw went into a batch or was outside both passes.
  for(const root of voxelRoots){
    const surfaces=root.userData.voxelBody.inner.children;
    let i=0;
    while(i<surfaces.length&&!surfaces[i].visible)i++;
    if(i===surfaces.length){root.visible=false;hiddenForRender.push(root);}
  }
  voxelRoots.length=0;
  if(voxelDraws&&renderer.sortObjects&&bulletLines.length>=4)
    voxelDraws.submitEffects(view,viewProjection,renderFrustum,hiddenForRender);
};
scene.onAfterRender=()=>{
  if(voxelDraws)voxelDraws.restore();
  for(const mesh of hiddenForRender)mesh.visible=true;
  hiddenForRender.length=0;
};

let last=performance.now();
let gameFrameRequest=null;
refreshPausedFrame=()=>{
  if(!started)renderer.render(scene,camera);
};
resumeGameLoop=()=>{
  if(gameFrameRequest!==null||!started)return;
  last=performance.now();
  resetSimulationClock();
  resetPerformanceHud(last);
  gameFrameRequest=requestAnimationFrame(tick);
};
suspendGameLoop=()=>{
  resetSimulationClock();
  pausePerformanceHud();
  if(gameFrameRequest===null)return;
  cancelAnimationFrame(gameFrameRequest);
  gameFrameRequest=null;
};
function tick(){
  gameFrameRequest=null;
  if(!started)return;
  const now=performance.now();
  const frameMs=Math.max(0.01,now-last);
  const dt=frameMs/1000;
  last=now;
  tickStart=now;
  update(dt);
  renderer.render(scene,camera);
  renderTime=performance.now()-tickStart-gameTime;
  updatePerformanceHud(frameMs,performance.now());
  if(PROFILE&&now>=profileNext){
    const el=document.getElementById('prof');
    if(el){
      el.style.display='block';
       const voxelStats=voxelPhysics.stats();
       el.textContent='game:'+gameTime.toFixed(1)+'ms render:'+renderTime.toFixed(1)+
         'ms speed:'+Math.hypot(player.vel.x,player.vel.z).toFixed(1)+
         ' pos:'+player.pos.x.toFixed(1)+','+player.pos.z.toFixed(1)+
         ' vox:'+voxelStats.voxels+' slabs:'+voxelStats.chunks;
    }
    profileNext=now+100;
  }
  if(started)gameFrameRequest=requestAnimationFrame(tick);
}

// Exercise the first bore, pressure wave and chip meshes during level
// loading. Keep their effects, callbacks and random stream off the live map.
function primeDestruction(){
  let seed=4832;
  const scratch=createVoxelDestructionEngine({THREE,scene:new THREE.Scene(),
    random:()=>((seed=Math.imul(seed,1664525)+1013904223)>>>0)/4294967296});
  const wall=scratch.registerBuilding({x:0,y:6,z:0,width:10,height:12,depth:8,voxelSize:0.25});
  const p=V(0,1,4);
  scratch.prepareDraws();
  for(let i=0;i<3;i++)scratch.damageAt(wall,p,2,V(0,0,-1));
  scratch.explode(p,{radius:2.6,power:1.1});
  // Run the first collision and particle upload paths on scratch data.
  scratch.update(scratch.physicsStep);
  // An exterior blast can skip the pressure flood entirely. Exercise
  // it just inside the breached wall while the scratch grid is live.
  scratch.explode(V(2,2,3.8),{radius:2.1,power:1});
  scratch.update(scratch.physicsStep);
  scratch.prepareDraws();
}

// The chase camera only submits part of the city. Upload the remaining
// surfaces once behind the play gate, without replacing the visible frame.
function primeCity(){
  if(voxelDraws){
    for(const kind of ['tracer','spark']){
      const line=acquireBulletEffect(kind);
      voxelDraws.primeEffect(line);
      releaseBulletEffect(line);
    }
    const dust=makeParticleMesh(geoSmoke,'smoke',0x776d61);
    voxelDraws.primeEffect(dust);
    releaseParticle(dust);
  }
  const view=new THREE.OrthographicCamera(-150,150,150,-150,0.1,500);
  view.position.set(0,190,0);view.up.set(0,0,-1);view.lookAt(0,0,0);
  const previous=renderer.getRenderTarget(),target=new THREE.WebGLRenderTarget(4,4);
  try{
    renderer.setRenderTarget(target);
    renderer.render(scene,view);
  }finally{
    renderer.setRenderTarget(previous);
    target.dispose();
  }
}

// Initialize the spawn contacts and rig without stepping the game clock.
if(renderer.setRenderTarget){
  primeDestruction();
  const {heading,jumpGrace}=player;
  groundStep(0,V());
  player.heading=heading;player.jumpGrace=jumpGrace;
  updateVehicles(0);
  // Build the parked fleet's spatial index and visit the static buckets
  // during load. Leave integration and impulses to the first real tick.
  rebuildActiveChunkGrid();
  for(const c of chunks)getStaticBoxCandidates(c.userData);
}
updateCam(1/60);
updateGuy(1/60);
renderer.render(scene,camera);
if(renderer.setRenderTarget)primeCity();

setTimeout(()=>{
  try{
    document.getElementById('loadmsg').textContent='fracturing building geometry…';
    setTimeout(()=>{
      try{
        const stats=buildGraph();
        updateHint(0);hintTimer=0;
        document.getElementById('loadmsg').textContent=
          stats.holds+' holds · '+stats.links+' links · '+voxelPhysics.stats().structures+' voxel buildings ready';
        setTimeout(()=>{
           document.getElementById('load').style.display='none';
           updateStatsUI();
         },700);
      }catch(e){
        errBox.style.display='block';
        errBox.textContent='⚠ cook failed: '+e.message;
      }
    },60);
  }catch(e){
    errBox.style.display='block';
    errBox.textContent='⚠ '+e.message;
  }
},80);
