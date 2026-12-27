/* Stylized military fleet: game-scale models and assisted flight, not a simulator. */
function militaryLoftGeometry(sections){
  const vertices=[],indices=[];
  for(const [z,width,bottom,top] of sections){
    const h=top-bottom;
    for(const [x,y] of [[-0.7,top],[0.7,top],[1,top-h*0.22],[1,bottom+h*0.2],
      [0.7,bottom],[-0.7,bottom],[-1,bottom+h*0.2],[-1,top-h*0.22]])vertices.push(x*width/2,y,z);
  }
  for(let s=0;s<sections.length-1;s++)for(let i=0;i<8;i++){
    const a=s*8+i,b=s*8+(i+1)%8,c=a+8,d=b+8;
    indices.push(a,c,b,b,c,d);
  }
  for(let i=1;i<7;i++){indices.push(0,i,i+1);const b=(sections.length-1)*8;indices.push(b,b+i+1,b+i);}
  const geometry=new THREE.BufferGeometry();geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
  geometry.setIndex(indices);geometry.computeVertexNormals();return geometry;
}
function buildMilitaryVehicle(type,root,part,mats){
  const {paint,dark,glass,rubber}=mats;
  glass.opacity=0.42;
  paint.shininess=type==='f35'?32:12;
  paint.flatShading=type==='abrams'||type==='bradley'||type==='humvee';
  const equipment={seat:V(-0.5,0.35,-0.5),roof:1.65,rotors:[],roadWheels:[],tracks:[],spool:0,gear:1,trackPhase:[0,0]};
  const wheel=(x,y,z,r)=>{
    const mesh=new THREE.Mesh(new THREE.CylinderGeometry(r,r,0.28,12),rubber);
    mesh.rotation.z=Math.PI/2;mesh.position.set(x,y,z);mesh.castShadow=true;root.add(mesh);
    const hub=new THREE.Mesh(new THREE.CylinderGeometry(r*0.6,r*0.6,0.3,10),paint);mesh.add(hub);
    for(let i=0;i<6;i++){
      const bolt=new THREE.Mesh(new THREE.BoxGeometry(0.045,0.32,0.045),dark);
      bolt.position.set(Math.cos(i*Math.PI/3)*r*0.35,0,Math.sin(i*Math.PI/3)*r*0.35);mesh.add(bolt);
    }
    mesh.userData.radius=r;mesh.userData.side=Math.sign(x)||1;
    equipment.roadWheels.push(mesh);return mesh;
  };
  const cabin=(width,front,back,top)=>{
    const mid=(front+back)/2,depth=back-front;
    part(width,top-0.35,0.035,0,(top+0.35)/2,front,glass);
    part(width,top-0.35,0.035,0,(top+0.35)/2,back,glass);
    for(const side of [-1,1]){
      part(0.035,top-0.35,depth,side*width/2,(top+0.35)/2,mid,glass);
      for(const z of [front,back])part(0.08,top,0.08,side*width/2,top/2,z);
    }
    part(width+0.1,0.12,depth+0.08,0,top,mid);
  };
  const barrel=(x,y,z,length,radius)=>{
    const mesh=new THREE.Mesh(new THREE.CylinderGeometry(radius,radius,length,10),dark);
    mesh.rotation.x=Math.PI/2;mesh.position.set(x,y,z);mesh.castShadow=true;root.add(mesh);return mesh;
  };
  const fin=(points,y,material=paint)=>{
    const shape=new THREE.Shape();shape.moveTo(points[0][0],points[0][1]);
    for(let i=1;i<points.length;i++)shape.lineTo(points[i][0],points[i][1]);shape.closePath();
    const mesh=new THREE.Mesh(new THREE.ExtrudeGeometry(shape,{depth:0.12,bevelEnabled:false}),material);
    mesh.rotation.x=Math.PI/2;mesh.position.y=y;mesh.castShadow=true;root.add(mesh);return mesh;
  };
  if(type==='humvee'){
    equipment.seat.set(-0.52,0.35,-0.35);
    cabin(2.05,-1.2,1.3,1.45);
    part(2.15,0.25,1.15,0,0.29,-1.8);
    for(const side of [-1,1]){
      part(0.12,0.45,2.3,side*1.04,0.23,0);
      part(0.18,0.08,0.45,side*1.13,0.65,-0.9,dark);
    }
    part(2.5,0.18,0.2,0,-0.15,-2.48,dark);
    part(0.65,0.18,0.65,0,1.57,0.25,dark);
    barrel(0,1.75,-0.35,1.1,0.055);equipment.roof=1.85;
    for(const side of [-1,1]){
      for(const z of [-0.58,0.65]){
        part(0.04,0.54,1.04,side*1.06,0.45,z);
        part(0.05,0.045,0.2,side*1.09,0.72,z+0.22,dark);
      }
      part(0.35,0.12,3.8,side*1.04,-0.03,0,dark);
      part(0.09,0.32,0.09,side*0.85,-0.13,-2.59,dark);
    }
    for(let i=0;i<7;i++)part(0.085,0.21,0.03,(i-3)*0.17,0.06,-2.42,dark);
    for(let i=0;i<6;i++)part(1.05,0.015,0.025,0,0.423,-1.45-i*0.1,dark);
    part(0.025,1.1,0.025,0.85,1.2,1.85,dark);
  }else if(type==='bradley'||type==='abrams'){
    const tank=type==='abrams',width=tank?3.7:3.3,length=tank?7.8:6.4;
    const trackBottom=-(tank?2.1:2.3)/2;
    equipment.seat.set(-0.8,-0.12,tank?-2.5:-1.9);equipment.roof=tank?1.75:2;
    part(width*0.78,0.6,length*0.87,0,0.24,0.15);
    // Open driver's hatch keeps the seated operator visible ahead of the turret.
    for(const side of [-1,1]){
      part(0.6,0.84,length*0.92,side*(width/2-0.3),trackBottom+0.42,0,rubber);
      for(let i=0;i<6;i++)wheel(side*(width/2-0.17),trackBottom+0.42,(i/5-0.5)*length*0.75,0.38);
      for(let i=0;i<48;i++){
        const link=part(0.64,0.065,0.19,side*(width/2-0.3),trackBottom+0.86,0,dark);
        equipment.tracks.push({mesh:link,side,index:i,halfLength:length*0.39,radius:0.4,centerY:trackBottom+0.43});
      }
      part(0.22,0.55,length*0.82,side*(width/2-0.35),0.1,0);
    }
    const turretStart=root.children.length;
    const turretShell=part(tank?2.6:1.65,0.65,tank?2.9:1.9,0,0.88,0.65);
    turretShell.geometry.dispose();turretShell.geometry=militaryLoftGeometry(tank?
      [[-1.65,1.55,-0.33,0.12],[-0.7,2.7,-0.33,0.33],[1.45,2.4,-0.33,0.28]]:
      [[-1.05,1.15,-0.33,0.1],[-0.4,1.75,-0.33,0.33],[1,1.55,-0.33,0.33]]);
    part(tank?2.3:1.5,0.14,tank?2.65:1.7,0,1.29,0.65);
    barrel(0,1.06,tank?-2.6:-1.65,tank?4.4:2.8,tank?0.115:0.06);
    part(0.58,0.12,0.65,0.5,1.42,0.75,dark);
    barrel(0.5,1.58,0.3,1.2,0.04);
    if(!tank)part(0.48,0.48,1.25,-1.02,1.24,0.25,dark);
    part(0.04,1,0.04,0.9,1.6,1.3,dark);
    for(const side of [-1,1]){
      for(let i=0;i<4;i++){const tube=barrel(side*1.15,1.02,-0.15+i*0.17,0.25,0.06);tube.rotation.x=0.8;}
      part(0.13,0.35,1.45,side*1.24,0.92,1.4,dark);
    }
    const turretParts=root.children.slice(turretStart),turret=new THREE.Group();turret.position.z=0.65;
    for(const mesh of turretParts){mesh.position.z-=0.65;turret.add(mesh);}root.add(turret);equipment.turret=turret;
    for(let i=0;i<9;i++)part(width*0.53,0.04,0.09,0,0.57,length*0.3+i*0.1,dark);
    const glacis=part(width*0.76,0.18,1,0,0.48,-length*0.34);glacis.rotation.x=-0.22;
    const hatch=new THREE.Mesh(new THREE.TorusGeometry(0.3,0.055,6,12),dark);
    hatch.rotation.x=Math.PI/2;hatch.position.set(equipment.seat.x,0.58,equipment.seat.z);root.add(hatch);
  }else if(type==='blackhawk'){
    root.geometry.dispose();root.geometry=militaryLoftGeometry([[-4.1,0.8,-0.1,0.25],[-3.35,2,-0.3,0.3],
      [0.9,2.1,-0.3,0.27],[1.8,0.6,-0.16,0.24],[4.9,0.27,0.1,0.32]]);
    equipment.seat.set(-0.48,0.35,-2.6);equipment.roof=2;
    cabin(2,-3.5,-1.8,1.5);
    const fuselage=part(2.1,1.15,3.2,0,0.73,-0.1);
    fuselage.geometry.dispose();fuselage.geometry=militaryLoftGeometry([[-1.6,1.9,-0.57,0.48],[-0.9,2.2,-0.57,0.57],[1.2,1.8,-0.4,0.5],[2.1,0.7,-0.25,0.1]]);
    for(const side of [-1,1]){
      part(0.035,0.52,1.15,side*1.065,1.05,-0.9,glass);
      part(0.035,0.5,0.85,side*1.065,1.05,0.8,glass);
    }
    part(0.48,0.45,3.6,0,0.35,3.25);
    part(0.18,1.55,0.8,0,0.9,4.6);
    part(2.9,0.1,0.5,0,0.58,3.9);
    part(1.5,0.42,1.8,0,1.47,0);
    for(const side of [-1,1]){
      barrel(side*0.64,1.47,1.05,0.65,0.23);
      part(0.035,0.06,1.9,side*1.08,1.39,-0.1,dark);
      part(0.055,0.06,0.26,side*1.13,0.82,-0.23,dark);
      const strut=part(0.11,0.65,0.11,side*1.1,-0.36,-1,dark);strut.rotation.z=side*0.25;
    }
    const rotor=new THREE.Group();rotor.position.set(0,1.94,-0.25);root.add(rotor);
    for(const angle of [0,Math.PI/2]){
      const blade=new THREE.Mesh(new THREE.BoxGeometry(10.5,0.06,0.22),dark);blade.rotation.y=angle;rotor.add(blade);
    }
    const tail=new THREE.Group();tail.position.set(-0.28,1.2,4.6);root.add(tail);
    for(const angle of [0,Math.PI/2]){
      const blade=new THREE.Mesh(new THREE.BoxGeometry(0.06,1.65,0.12),dark);blade.rotation.x=angle;tail.add(blade);
    }
    equipment.rotors.push({mesh:rotor,axis:'y'},{mesh:tail,axis:'x'});
    for(const side of [-1,1])wheel(side*1.2,-0.78,-1,0.32);
    wheel(0,-0.78,3.2,0.28);
  }else{
    equipment.seat.set(0,-0.12,-2.65);equipment.roof=1.6;
    root.geometry.dispose();root.geometry=militaryLoftGeometry([[-5,0.12,-0.05,0.08],[-3.4,1.35,-0.25,0.25],
      [-1.1,2.3,-0.45,0.45],[1.8,2.05,-0.38,0.35],[4.65,1.05,-0.3,0.24],[5,0.8,-0.25,0.2]]);
    const nose=new THREE.Mesh(new THREE.ConeGeometry(0.76,2,4),paint);
    nose.rotation.x=-Math.PI/2;nose.position.set(0,0,-4.1);root.add(nose);
    const canopy=new THREE.Mesh(new THREE.SphereGeometry(0.8,12,8),glass);
    canopy.scale.set(0.85,1.5,1.55);canopy.position.set(0,0.57,-2.5);root.add(canopy);
    for(const side of [-1,1]){
      fin([[side*0.55,-1.7],[side*4,1.6],[side*3.6,2.3],[side*0.55,1.6]],0.15);
      fin([[side*0.55,2.5],[side*2.1,3.65],[side*1.9,4.5],[side*0.55,4]],0.38);
      const stabilizer=fin([[-0.9,0],[-0.35,1.5],[0.5,1.4],[0.95,0]],0);
      stabilizer.rotation.set(0,Math.PI/2,-side*0.32);stabilizer.position.set(side*0.72,0.25,3.25);
      part(0.45,0.48,1.8,side*0.84,-0.08,-0.45,dark);
      wheel(side*1.1,-0.53,0.9,0.3);
    }
    barrel(0,0,4.72,0.55,0.5);wheel(0,-0.53,-3.1,0.3);
    equipment.exhaust=part(0.52,0.3,0.12,0,0,5.02,new THREE.MeshBasicMaterial({color:0xffa456}));
    equipment.exhaust.visible=false;
    const fanDoor=part(0.95,0.06,0.95,0,0.52,-0.75);equipment.fanDoor=fanDoor;
    for(const side of [-1,1]){
      for(const z of [-0.5,1.1,2.65])part(0.02,0.02,0.5,side*0.58,0.42,z,dark);
      part(0.28,0.015,0.5,side*2,0.17,1.5,dark);
    }
  }
  // Aircraft wheels retract as one assembly, with visible landing struts.
  if(type==='blackhawk'||type==='f35')for(const mesh of equipment.roadWheels){
    const strut=part(0.07,0.42,0.07,mesh.position.x,mesh.position.y+0.25,mesh.position.z,dark);
    mesh.userData.strut=strut;
  }
  return equipment;
}
function syncTrackBelt(eq){
  const [left,right]=eq.trackPhase;
  if(Math.abs(left-eq.renderedLeft)<0.001&&Math.abs(right-eq.renderedRight)<0.001)return;
  eq.renderedLeft=left;eq.renderedRight=right;
  const matrices=eq.trackMesh.instanceMatrix.array;
  let offset=0;
  for(const link of eq.tracks){
    const straight=2*link.halfLength,arc=Math.PI*link.radius,total=2*(straight+arc);
    let p=((link.index/48*total+eq.trackPhase[link.side<0?0:1])%total+total)%total;
    let z,y,angle=0;
    if(p<straight){z=-link.halfLength+p;y=link.radius;}
    else if((p-=straight)<arc){angle=p/link.radius;z=link.halfLength+Math.sin(angle)*link.radius;y=Math.cos(angle)*link.radius;}
    else if((p-=arc)<straight){z=link.halfLength-p;y=-link.radius;angle=Math.PI;}
    else{p-=straight;angle=Math.PI+p/link.radius;z=-link.halfLength+Math.sin(angle)*link.radius;y=Math.cos(angle)*link.radius;}
    const x=link.mesh.position.x;
    y+=link.centerY;
    link.mesh.position.set(x,y-eq.centerLift,z);link.mesh.rotation.x=angle;
    // The batch itself inherits the chassis centre lift. Rotate the local
    // voxel offsets about this link's axle once per belt movement.
    const c=Math.cos(angle),s=Math.sin(angle);
    for(const cell of eq.trackCells){
      matrices[offset]=1;matrices[offset+5]=c;matrices[offset+6]=s;
      matrices[offset+9]=-s;matrices[offset+10]=c;
      matrices[offset+12]=x+cell.x;
      matrices[offset+13]=y+cell.y*c-cell.z*s;
      matrices[offset+14]=z+cell.y*s+cell.z*c;
      matrices[offset+15]=1;offset+=16;
    }
  }
  eq.trackMesh.instanceMatrix.needsUpdate=true;
}
function animateMilitaryVehicle(vehicle,dt,speed){
  const eq=vehicle.equipment,body=vehicle.body;
  for(const wheel of eq.roadWheels){
    const travel=speed+(vehicle.spec.tracked?body.angVel.y*wheel.userData.side*vehicle.spec.width/2:0);
    // Cylinders use local Y as their axle, even after their mounting rotation.
    wheel.rotateY(-travel*dt/wheel.userData.radius);
  }
  if(eq.trackMesh){
    for(let i=0;i<2;i++)eq.trackPhase[i]+=dt*(speed+body.angVel.y*(i===0?-1:1)*vehicle.spec.width/2);
    syncTrackBelt(eq);
  }
  if(eq.turret&&vehicle===drivenVehicle){
    const forward=body.axes[2],yaw=Math.atan2(forward.x,forward.z);
    const delta=Math.atan2(Math.sin(camYaw-yaw-eq.turret.rotation.y),Math.cos(camYaw-yaw-eq.turret.rotation.y));
    eq.turret.rotation.y+=THREE.MathUtils.clamp(delta,-0.65*dt,0.65*dt);
  }
}
function updateMilitaryFlight(vehicle,dt,piloting){
  const body=vehicle.body,spec=vehicle.spec;
  const eq=vehicle.equipment;
  eq.spool+=(Number(piloting)-eq.spool)*(1-Math.exp(-(piloting?3.5:0.8)*dt));
  const forward=vehicleForward,right=vehicleRight,up=vehicleUp;
  if(piloting){
    const throttle=(keys.KeyW?1:0)-(keys.KeyS?1:0);
    const vertical=(keys.Space?1:0)-((keys.ControlLeft||keys.ControlRight)?1:0);
    const turn=(keys.KeyA?1:0)-(keys.KeyD?1:0);
    // Assisted hover/VTOL uses forces in the fixed tick. Collisions and gravity
    // still run afterwards; no flight path teleports through structures.
    const targetSpeed=throttle*(throttle<0?8:spec.topSpeed);
    const change=THREE.MathUtils.clamp(targetSpeed-body.vel.dot(forward),-spec.acceleration*dt,spec.acceleration*dt);
    body.vel.addScaledVector(forward,change*eq.spool);
    body.vel.addScaledVector(right,-body.vel.dot(right)*(1-Math.exp(-2*dt)));
    if(up.y>0.35){
      body.vel.y+=eq.spool*(WORLD_GRAVITY*dt+(vertical*7-body.vel.y)*(1-Math.exp(-3*dt)));
      const flightBlend=body.supported?0:1;
      body.angVel.x-=(up.z+throttle*0.09*flightBlend)*10*dt+body.angVel.x*Math.min(1,4*dt);
      body.angVel.z+=(up.x+turn*0.14*flightBlend)*10*dt-body.angVel.z*Math.min(1,4*dt);
    }
    body.angVel.y+=(turn*spec.steering-body.angVel.y)*(1-Math.exp(-5*dt));
  }
  for(const rotor of eq.rotors)rotor.mesh.rotation[rotor.axis]+=eq.spool*34*dt;
  if(vehicle.type==='f35'){
    const deploy=body.position.y-body.half.y<4||body.vel.y<-0.5||!piloting;
    eq.gear+=(Number(deploy)-eq.gear)*(1-Math.exp(-2*dt));
    for(const wheel of eq.roadWheels){
      wheel.position.y=wheel.userData.restY+(1-eq.gear)*0.65;
      wheel.visible=eq.gear>0.08;wheel.userData.strut.visible=wheel.visible;
    }
    eq.fanDoor.rotation.x+=(Math.max(0,1-Math.abs(body.vel.dot(forward))/25)*eq.spool*1.2-eq.fanDoor.rotation.x)*(1-Math.exp(-3*dt));
  }
  if(vehicle.equipment.exhaust)vehicle.equipment.exhaust.visible=piloting&&!!keys.KeyW;
  animateMilitaryVehicle(vehicle,dt,body.vel.dot(forward));
}
