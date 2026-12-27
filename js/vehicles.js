/* Vehicles share the world's rigid contacts, gravity, swept collision and rubble solver. */
const vehicles=[];
let drivenVehicle=null;
const VEHICLE_TYPES={
  car:{name:'CAR',color:0xdb6544,width:1.9,height:1.45,length:4.1,mass:1200,acceleration:12,topSpeed:32,steering:0.52,wheel:0.38},
  truck:{name:'TRUCK',color:0xe4ad48,width:2.4,height:2.1,length:5.8,mass:3400,acceleration:9,topSpeed:24,steering:0.43,wheel:0.51},
  warthog:{name:'WARTHOG',color:0x71834c,width:2.7,height:1.7,length:4.7,mass:2400,acceleration:15,topSpeed:35,steering:0.6,wheel:0.57},
  // Game-scale dimensions and handling, tuned for the destruction playground.
  humvee:{name:'HUMVEE',military:true,color:0xa49568,width:2.5,height:1.9,length:4.8,mass:3200,acceleration:12,topSpeed:28,steering:0.52,wheel:0.48},
  bradley:{name:'M2 BRADLEY',military:true,tracked:true,color:0xb1a078,width:3.3,height:2.3,length:6.4,mass:18000,acceleration:11,topSpeed:19,steering:0.65,wheel:0.44},
  abrams:{name:'M1 ABRAMS',military:true,tracked:true,color:0xc4b287,width:3.7,height:2.1,length:7.8,mass:30000,acceleration:10,topSpeed:21,steering:0.6,wheel:0.48},
  blackhawk:{name:'UH-60 BLACK HAWK',military:true,flight:true,color:0x414c3a,width:3,height:2.2,length:10,mass:6000,acceleration:10,topSpeed:32,steering:0.55,wheel:0.32,hullWidth:2.2},
  f35:{name:'F-35B LIGHTNING II',military:true,flight:true,color:0x7e8990,width:8,height:1.7,length:10,mass:10000,acceleration:18,topSpeed:65,steering:0.45,wheel:0.3,hullWidth:1.5}
};
const vehicleForward=V(),vehicleRight=V(),vehicleUp=V(),vehiclePoint=V();
const vehicleRay=new THREE.Raycaster();
function createVehicle(type,x,z,yaw=0){
  const spec=VEHICLE_TYPES[type];
  if(!spec)throw new Error('Unknown vehicle type: '+type);
  const paint=new THREE.MeshPhongMaterial({color:spec.color,shininess:35});
  const dark=new THREE.MeshPhongMaterial({color:0x202932,shininess:20});
  const glass=new THREE.MeshPhongMaterial({color:0x74b6cb,shininess:95,transparent:true,opacity:0.22,depthWrite:false});
  const rubber=new THREE.MeshLambertMaterial({color:0x171b20});
  const root=new THREE.Mesh(new THREE.BoxGeometry(spec.hullWidth||spec.width*0.83,0.42,spec.length),paint);
  root.position.set(x,spec.height/2+0.03,z);root.rotation.y=yaw;
  const part=(w,h,d,px,py,pz,mat=paint)=>{
    const mesh=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),mat);
    mesh.position.set(px,py,pz);mesh.castShadow=true;mesh.receiveShadow=true;root.add(mesh);return mesh;
  };
  const equipment=spec.military?buildMilitaryVehicle(type,root,part,{paint,dark,glass,rubber}):null;
  const roof=equipment?equipment.roof:1.4;
  if(equipment){
    // Military silhouettes and moving parts are authored in their own module.
  }else if(type==='car'){
    part(1.55,1.05,0.04,0,0.82,-0.85,glass);
    part(1.55,1.05,0.04,0,0.82,1,glass);
    for(const side of [-1,1]){
      part(0.04,1.05,1.85,side*0.78,0.82,0.1,glass);
      for(const z of [-0.85,1])part(0.07,1.15,0.07,side*0.78,0.82,z);
    }
    part(1.65,0.09,2,0,roof,0.1);
  }else if(type==='truck'){
    part(2,1.05,0.04,0,0.82,-2.27,glass);
    part(2,1.05,0.04,0,0.82,-0.62,glass);
    for(const side of [-1,1]){
      part(0.04,1.05,1.65,side,0.82,-1.45,glass);
      for(const z of [-2.27,-0.62])part(0.08,1.15,0.08,side,0.82,z);
    }
    part(2.12,0.12,1.8,0,roof,-1.45);
    part(2.05,0.16,2.85,0,0.26,1.25,dark);
    for(const side of [-1,1])part(0.13,0.52,2.85,side*1.01,0.5,1.25);
    part(2.12,0.52,0.12,0,0.5,2.65);
  }else{
    // Wide exposed tires, open cockpit, roll cage and rear turret silhouette.
    part(2.1,0.24,1.25,0,0.29,-1.35);
    for(const side of [-1,1]){
      part(0.12,1.4,0.12,side*0.83,0.7,0.55,dark);
      part(0.12,1.4,0.12,side*0.83,0.7,-0.8,dark);
      part(0.12,0.12,1.55,side*0.83,1.4,-0.12,dark);
    }
    part(1.8,0.12,0.12,0,1.4,0.55,dark);
    part(0.25,0.7,0.25,0,0.4,1.3,dark);
    part(0.6,0.25,0.65,0,0.87,1.3,dark);
    part(0.12,0.12,1.35,0,0.87,0.5,dark);
  }
  const driverSeat=equipment?equipment.seat:V(type==='truck'?-0.5:-0.45,0.35,type==='truck'?-1.15:0.18);
  for(const side of (driverSeat.x===0?[1]:[-1,1])){
    part(0.55,0.12,0.6,side*Math.abs(driverSeat.x),driverSeat.y-0.12,driverSeat.z,dark);
    part(0.55,0.62,0.12,side*Math.abs(driverSeat.x),driverSeat.y+0.25,driverSeat.z+0.28,dark);
  }
  const steeringWheel=new THREE.Group();
  steeringWheel.position.copy(driverSeat).add(V(0,0.35,-0.5));
  const rim=new THREE.Mesh(new THREE.TorusGeometry(0.22,0.025,6,16),dark);
  steeringWheel.add(rim);
  const spoke=new THREE.Mesh(new THREE.BoxGeometry(0.43,0.035,0.035),dark);steeringWheel.add(spoke);
  root.add(steeringWheel);
  const light=new THREE.MeshBasicMaterial({color:0xffedb4});
  const tail=new THREE.MeshBasicMaterial({color:0xf34432});
  for(const side of [-1,1]){
    part(0.32,0.13,0.06,side*spec.width*0.3,0,-spec.length/2-0.02,light);
    part(0.25,0.12,0.06,side*spec.width*0.3,0,spec.length/2+0.02,tail);
  }
  const wheels=[];
  for(const side of (spec.tracked||spec.flight?[]:[-1,1]))for(const end of [-1,1]){
    const pivot=new THREE.Group();
    pivot.position.set(side*spec.width*0.43,-spec.height/2+spec.wheel,end*spec.length*0.32);
    const tire=new THREE.Mesh(new THREE.CylinderGeometry(spec.wheel,spec.wheel,0.32,12),rubber);
    tire.rotation.z=Math.PI/2;tire.castShadow=true;pivot.add(tire);
    const hub=new THREE.Mesh(new THREE.CylinderGeometry(spec.wheel*0.48,spec.wheel*0.48,0.34,8),dark);
    hub.rotation.z=Math.PI/2;tire.add(hub);hub.rotation.z=0;
    root.add(pivot);wheels.push({pivot,tire,front:end===-1});
  }
  // Enclose the seated cabin while preserving the authored tire contact height.
  if(equipment)buildMilitaryVoxelModel(type,root,equipment,wheels);
  const collisionHeight=spec.height/2+roof+0.06;
  const centerLift=(collisionHeight-spec.height)/2;
  root.geometry.translate(0,-centerLift,0);
  for(const child of root.children)child.position.y-=centerLift;
  for(const wheel of wheels)wheel.restY=wheel.pivot.position.y;
  driverSeat.y-=centerLift;root.position.y+=centerLift;
  if(equipment){
    equipment.centerLift=centerLift;
    for(const wheel of equipment.roadWheels)wheel.userData.restY=wheel.position.y;
  }
  root.userData={kind:'vehicle',vehicle:true,size:V(spec.width,collisionHeight,spec.length),mass:spec.mass,vel:V(),angVel:V()};
  prepareChunkBody(root);
  // Tire traction is directional and applied below; chassis friction stays low.
  root.userData.friction=0.04;
  const hull=new THREE.Mesh(new THREE.BoxGeometry(spec.width,collisionHeight,spec.length),dark);
  root.raycast=(raycaster,hits)=>{
    root.updateMatrixWorld(true);hull.matrixWorld.copy(root.matrixWorld);
    const start=hits.length;THREE.Mesh.prototype.raycast.call(hull,raycaster,hits);
    for(let i=start;i<hits.length;i++)hits[i].object=root;
  };
  scene.add(root);chunks.push(root);root.castShadow=true;root.receiveShadow=true;
  addOccluder(root);
  root.updateMatrixWorld(true);
  const vehicle={type,spec,mesh:root,body:root.userData,wheels,driverSeat,steeringWheel,equipment,steer:0,ramCooldown:0};
  root.userData.vehicleState=vehicle;vehicles.push(vehicle);
  if(equipment)animateMilitaryVehicle(vehicle,0,0);
  return vehicle;
}
function spawnWorldVehicles(){
  if(vehicles.length)return;
  createVehicle('car',4,20);
  createVehicle('truck',10,23);
  createVehicle('warthog',17,21);
  createVehicle('humvee',-20,53);
  createVehicle('bradley',-10,53);
  createVehicle('abrams',1,53);
  createVehicle('blackhawk',17,55);
  createVehicle('f35',34,55);
}

// The fleet has tens of thousands of voxel instances. Even behind the
// camera each assembly normally draws into the directional shadow map.
// Intersect its bounding sphere swept along the sunlight with the view
// planes. A common interval is required for any visible shadow or vehicle.
const vehicleView=new THREE.Frustum(),vehicleProjection=new THREE.Matrix4();
const sunlight=V(),hiddenVehicles=[];
function vehicleOrShadowInView(center,radius,planes,direction,range){
  let near=0,far=range;
  for(const plane of planes){
    const d=plane.distanceToPoint(center)+radius;
    const slope=plane.normal.dot(direction);
    if(slope>0)near=Math.max(near,-d/slope);
    else if(slope<0)far=Math.min(far,-d/slope);
    else if(d<0)return false;
    if(near>far)return false;
  }
  return true;
}
scene.onBeforeRender=(renderer,world,view)=>{
  vehicleView.setFromProjectionMatrix(vehicleProjection.multiplyMatrices(view.projectionMatrix,view.matrixWorldInverse));
  sunlight.subVectors(sun.target.position,sun.position).normalize();
  const range=renderer.shadowMap.enabled?sun.shadow.camera.far:0;
  for(const v of vehicles){
    // A full vehicle length from the centre encloses all moving parts
    // including rotors and the extended barrel. Pad for the PCF filter.
    const radius=v.spec.length+1;
    if(!v.mesh.visible||vehicleOrShadowInView(v.mesh.position,radius,vehicleView.planes,sunlight,range))continue;
    hiddenVehicles.push(v.mesh);
    v.mesh.visible=false;
  }
};
scene.onAfterRender=()=>{
  for(const mesh of hiddenVehicles)mesh.visible=true;
  hiddenVehicles.length=0;
};

function nearbyVehicle(){
  if(player.mode!=='ground')return null;
  let nearest=null,best=Infinity;
  for(const vehicle of vehicles){
    const body=vehicle.body;
    vehiclePoint.copy(player.pos);vehiclePoint.y+=0.8;
    vehiclePoint.sub(body.position);
    const distance=Math.hypot(Math.max(0,Math.abs(vehiclePoint.dot(body.axes[0]))-body.half.x),
      Math.max(0,Math.abs(vehiclePoint.dot(body.axes[1]))-body.half.y),
      Math.max(0,Math.abs(vehiclePoint.dot(body.axes[2]))-body.half.z));
    if(distance>2||distance>=best||body.vel.length()>3)continue;
    const origin=player.pos.clone().add(V(0,1,0));
    const direction=body.position.clone().sub(origin),length=direction.length();
    vehicleRay.set(origin,direction.normalize());vehicleRay.near=0.05;vehicleRay.far=length;
    if(vehicleRay.intersectObjects(getCameraOccluderCandidates(origin,direction,length),false)
      .some(hit=>hit.object!==vehicle.mesh))continue;
    nearest=vehicle;best=distance;
  }
  return nearest;
}
function interactVehicle(){
  if(drivenVehicle)return exitVehicle();
  const vehicle=nearbyVehicle();
  if(!vehicle)return false;
  drivenVehicle=vehicle;clearGameInput();player.mode='vehicle';
  player.hold=-1;player.onGround=false;player.jumpBuffer=0;player.climbBuffer=0;
  syncVehicleDriver();
  flashHint(vehicleControls(vehicle));
  return true;
}
function exitVehicle(){
  const vehicle=drivenVehicle;
  if(!vehicle)return false;
  if(vehicle.spec.flight&&!vehicle.body.supported){flashHint('Land before exiting',true);return true;}
  if(vehicle.body.vel.length()>2.5){flashHint('Brake to a stop before exiting',true);return true;}
  // Check both doors and both ends; never eject the capsule into a wall.
  for(const offset of [V(vehicle.spec.width/2+0.85,0,0),V(-vehicle.spec.width/2-0.85,0,0),
    V(0,0,vehicle.spec.length/2+0.85),V(0,0,-vehicle.spec.length/2-0.85)]){
    offset.applyQuaternion(vehicle.mesh.quaternion).add(vehicle.mesh.position);
    const floor=groundBelow(offset.x,offset.z,vehicle.mesh.position.y+1);
    if(!Number.isFinite(floor)||Math.abs(floor-(vehicle.mesh.position.y-vehicle.body.half.y))>1.5)continue;
    offset.y=floor;
    if(!quickClimbLandingClear(offset))continue;
    const origin=vehicle.mesh.position.clone();
    const direction=offset.clone().add(V(0,1,0)).sub(origin),length=direction.length();
    vehicleRay.set(origin,direction.normalize());vehicleRay.near=0.05;vehicleRay.far=length;
    if(vehicleRay.intersectObjects(getCameraOccluderCandidates(origin,direction,length),false)
      .some(hit=>hit.object!==vehicle.mesh))continue;
    drivenVehicle=null;player.mode='ground';player.pos.copy(offset);player.vel.set(0,0,0);
    player.onGround=true;clearGameInput();resetSimulationClock();flashHint('On foot — E to drive');return true;
  }
  flashHint('Exit blocked — move to an open space',true);return true;
}
function syncVehicleDriver(){
  if(!drivenVehicle)return;
  player.pos.copy(drivenVehicle.mesh.position);player.pos.y+=0.15;
  player.vel.copy(drivenVehicle.body.vel);
}
function updateVehicles(dt){
  for(const vehicle of vehicles){
    const body=vehicle.body,spec=vehicle.spec,driving=vehicle===drivenVehicle;
    vehicle.ramCooldown=Math.max(0,vehicle.ramCooldown-dt);
    vehicleForward.set(0,0,-1).applyQuaternion(vehicle.mesh.quaternion);
    vehicleRight.copy(body.axes[0]);vehicleUp.copy(body.axes[1]);
    const speed=body.vel.dot(vehicleForward);
    const throttle=driving?((keys.KeyW?1:0)-(keys.KeyS?1:0)):0;
    const brake=driving&&keys.Space;
    const steer=driving?((keys.KeyA?1:0)-(keys.KeyD?1:0)):0;
    vehicle.steer+=(steer*spec.steering-vehicle.steer)*(1-Math.exp(-8*dt));
    vehicle.steeringWheel.rotation.z=-vehicle.steer*1.5;
    if(spec.flight){updateMilitaryFlight(vehicle,dt,driving);continue;}
    // No engine thrust or steering in mid-air or while upside down.
    if(body.supported&&vehicleUp.y>0.35){
      const acceleration=throttle*speed<0?spec.acceleration*1.8:spec.acceleration;
      if(!brake&&(throttle*speed<0||Math.abs(speed)<(throttle<0?9:spec.topSpeed)))
        body.vel.addScaledVector(vehicleForward,throttle*acceleration*dt);
      body.vel.addScaledVector(vehicleRight,-body.vel.dot(vehicleRight)*(1-Math.exp(-8*dt)));
      body.vel.addScaledVector(vehicleForward,-speed*(1-Math.exp(-(brake?7:(!driving?2:0.08))*dt)));
      const yawRate=spec.tracked?steer*spec.steering*(speed< -0.5?-1:1):speed*Math.tan(vehicle.steer)/(spec.length*0.64);
      body.angVel.y+=(yawRate-body.angVel.y)*(1-Math.exp(-9*dt));
      // Suspension resists rolling but does not snap the chassis upright.
      body.angVel.x-=vehicleUp.z*12*dt+body.angVel.x*Math.min(1,5*dt);
      body.angVel.z+=vehicleUp.x*12*dt-body.angVel.z*Math.min(1,5*dt);
    }
    if(vehicle.equipment)animateMilitaryVehicle(vehicle,dt,speed);
    for(const wheel of vehicle.wheels){
      wheel.pivot.rotation.y=wheel.front?vehicle.steer:0;
      wheel.tire.rotateY(-speed*dt/spec.wheel);
      // Short visual suspension travel follows the same live ground queries
      // as the character; the chassis remains owned by rigid-body contacts.
      vehiclePoint.set(wheel.pivot.position.x,wheel.restY,wheel.pivot.position.z)
        .applyQuaternion(vehicle.mesh.quaternion).add(body.position);
      const floor=body.supported?groundBelow(vehiclePoint.x,vehiclePoint.z,vehiclePoint.y):0;
      const travel=body.supported?THREE.MathUtils.clamp((floor+spec.wheel-vehiclePoint.y)/Math.max(0.4,vehicleUp.y),-0.12,0.16):-0.12;
      wheel.pivot.position.y+=(wheel.restY+travel-wheel.pivot.position.y)*(1-Math.exp(-16*dt));
    }
  }
}
function vehicleImpact(body,box,normal,point){
  const vehicle=body.vehicleState;
  if(!vehicle||vehicle.ramCooldown>0)return false;
  const speed=Math.max(0,body.vel.dot(normal));
  if(speed<4)return false;
  const target=structuralTargetForMesh(box.owner);
  if(!target)return false;
  const energy=body.mass*speed*speed/2;
  const direction=normal.clone();
  let broken=false;
  if(target.voxelManaged){
    // SAT's contact point can be a bumper corner. Centre the swept damage
    // corridor on the chassis so both sides of the vehicle fit the breach.
    const reach=point.clone().sub(body.position).dot(direction);
    const front=body.position.clone().addScaledVector(direction,reach-0.15);
    /* Kinetic energy sets which materials give way: a car punches brick, a
       loaded truck concrete, a tank goes through almost anything. */
    const cube=Math.cbrt(energy/1000);
    /* The bore circumscribes the frontal profile so the corners clear too. */
    const radius=Math.hypot(vehicle.spec.width*0.5,body.half.y+0.2)*1.05;
    const maxVoxels=Math.round(Math.min(900,energy/450));
    broken=voxelPhysics.bore(target.voxelStructure,front,direction,{
      power:Math.min(1.3,0.24+cube/13),radius,length:0.6+speed*0.05,
      maxVoxels,energy:maxVoxels,debris:Math.min(40,maxVoxels>>2),chip:0.5})>0;
  }else{
    broken=damageStructureFromImpact(target,box.owner,point,Math.min(40,energy/1500),direction);
  }
  vehicle.ramCooldown=0.08;
  if(broken){
    body.vel.multiplyScalar(0.86);spawnDebrisDust(point,1);
    if(vehicle===drivenVehicle)camShake=Math.max(camShake,0.12);
  }
  /* A breach reshapes the merged colliders; this tick's contact was computed
     against the old wall, so let the chassis carry on into the opening. */
  return broken||box.active===false;
}
function vehicleHint(){
  if(drivenVehicle)return vehicleControls(drivenVehicle);
  const nearby=nearbyVehicle();return nearby?'E — '+(nearby.spec.flight?'pilot ':'drive ')+nearby.spec.name:'';
}
function vehicleControls(vehicle){
  return vehicle.spec.name+' · '+Math.round(vehicle.body.vel.length()*3.6)+' km/h · '+
    (vehicle.spec.flight?'W/S forward/back · A/D yaw · SPACE rise · CTRL descend · E exit after landing':
      'W/S drive · A/D steer · SPACE brake · E exit');
}
