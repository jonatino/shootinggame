/* Combine stable opaque surfaces without baking in their transforms.
   The original meshes stay authoritative for cuts, visibility and raycasts.
   A new geometry or a write to an existing buffer cancels its slot before
   the next draw, so active fractures use the regular chunk path immediately. */
function createVoxelDraws(renderer,scene){
  if(!renderer.capabilities||!renderer.capabilities.isWebGL2||
     renderer.capabilities.maxVertexUniforms<256)return null;

  const size=16,groups=[],candidates=[],records=new WeakMap(),masked=[];
  let frame=1;
  const mv=new THREE.Matrix4(),normal=new THREE.Matrix3(),sphere=new THREE.Sphere();

  // The same local vertices and lattice coordinates feed the original
  // lighting shader. Supply exactly the matrices Three would upload for each
  // mesh, including a separate model-view matrix for the depth pass.
  function bindMatrices(material,matrices,base){
    material.onBeforeCompile=shader=>{
      if(base)base.onBeforeCompile(shader,renderer);
      shader.uniforms.surfaceView={value:matrices.view};
      let declarations=`attribute float surface;
uniform mat4 surfaceView[${size}];
`;
      let src=shader.vertexShader;
      if(base){
        shader.uniforms.surfaceWorld={value:matrices.world};
        shader.uniforms.surfaceNormal={value:matrices.normal};
        declarations+=`uniform mat4 surfaceWorld[${size}];
uniform mat3 surfaceNormal[${size}];
`;
        src=src.replace('#include <defaultnormal_vertex>',
          THREE.ShaderChunk.defaultnormal_vertex.replace('normalMatrix','surfaceNormal[slot]'))
          .replace('#include <worldpos_vertex>',
            THREE.ShaderChunk.worldpos_vertex.replace('modelMatrix','surfaceWorld[slot]'));
      }
      shader.vertexShader=declarations+src.replace('void main() {',`void main() {
        int slot=int(surface);
        if(surfaceView[slot][3][3]==0.0){gl_Position=vec4(2.,2.,2.,1.);return;}`)
        .replace('#include <project_vertex>',
          THREE.ShaderChunk.project_vertex.replace('modelViewMatrix','surfaceView[slot]'));
    };
    material.customProgramCacheKey=()=>base?'surface-'+base.type+'-'+base.customProgramCacheKey():'surface-depth-v1';
  }
  function pack(parts,rig=false){
    let vertices=0,indices=0;
    for(const p of parts){
      vertices+=p.geometry.attributes.position.count;
      indices+=p.geometry.index.count;
    }
    const g=new THREE.BufferGeometry();
    for(const name of ['position','normal','color']){
      if(rig&&name==='color'){
        const colors=new Float32Array(vertices*3);
        let offset=0;
        for(const p of parts){
          const {r,g,b}=p.material.color;
          for(let i=0;i<p.geometry.attributes.position.count;i++){
            colors[offset++]=r;colors[offset++]=g;colors[offset++]=b;
          }
        }
        g.setAttribute(name,new THREE.BufferAttribute(colors,3));
        continue;
      }
      const source=parts[0].geometry.attributes[name];
      const data=new source.array.constructor(vertices*3);
      let k=0;
      for(const p of parts){
        const a=p.geometry.attributes[name];
        data.set(a.array.subarray(0,a.count*3),k);k+=a.count*3;
      }
      g.setAttribute(name,new THREE.BufferAttribute(data,3,source.normalized));
    }
    const index=vertices<65536?new Uint16Array(indices):new Uint32Array(indices);
    const slot=new Uint8Array(vertices);
    let offset=0,first=0;
    for(let k=0;k<parts.length;k++){
      const geo=parts[k].geometry,src=geo.index;
      parts[k].start=offset;parts[k].end=offset+src.count;
      for(let i=0;i<src.count;i++)index[offset++]=first+src.array[i];
      const end=first+geo.attributes.position.count;
      slot.fill(k,first,end);first=end;
    }
    g.setIndex(new THREE.BufferAttribute(index,1));
    g.setAttribute('surface',new THREE.BufferAttribute(slot,1));
    const material=parts[0].mesh.material.clone();
    if(rig){material.vertexColors=true;material.color.setHex(0xffffff);}
    addGroup(new THREE.Mesh(g,material),parts,rig);
  }
  // The character and civilian vehicles use rigid parts with solid colors.
  // Draw matching material settings together, retaining independent poses,
  // weapon visibility, camera fades and shadow reception.
  function addRig(root){
    const sets=new Map();
    root.traverse(mesh=>{
      const m=mesh.material,g=mesh.geometry;
      if(!mesh.isMesh||!mesh.castShadow||mesh.isInstancedMesh||!g.index||
         !m.visible||m.transparent||m.map||m.vertexColors||m.side!==THREE.FrontSide||
         !(m.isMeshLambertMaterial||m.isMeshPhongMaterial))return;
      if(!g.boundingSphere)g.computeBoundingSphere();
      const key=[m.type,mesh.receiveShadow,m.shininess,m.specular&&m.specular.getHex()].join('/');
      let parts=sets.get(key);
      if(!parts){parts=[];sets.set(key,parts);}
      parts.push({mesh,geometry:g,material:m});
    });
    for(const parts of sets.values()){
      while(parts.length>=3)pack(parts.splice(0,size),true);
    }
  }
  // Actor limbs already have immutable instance transforms and colors.
  // Copy these once. Only the pivot matrices change when walking or
  // detaching a limb, and the original instances still handle hits.
  function addActors(actors){
    const parts=[];
    for(const actor of actors)for(const mesh of actor.voxelMeshes)parts.push({mesh});
    while(parts.length){
      const group=parts.splice(0,size);
      const count=group.reduce((n,p)=>n+p.mesh.count,0);
      const base=group[0].mesh,geometry=base.geometry.clone();
      const mesh=new THREE.InstancedMesh(geometry,base.material.clone(),count);
      const colors=new Float32Array(count*3),slots=new Uint8Array(count);
      let first=0;
      for(let k=0;k<group.length;k++){
        const m=group[k].mesh;
        mesh.instanceMatrix.array.set(m.instanceMatrix.array,first*16);
        colors.set(m.instanceColor.array,first*3);
        slots.fill(k,first,first+m.count);first+=m.count;
      }
      geometry.setAttribute('surface',new THREE.InstancedBufferAttribute(slots,1));
      mesh.instanceColor=new THREE.InstancedBufferAttribute(colors,3);
      addGroup(mesh,group,true);
    }
  }
  function addGroup(mesh,parts,actors){
    const color={view:new Float32Array(16*size),world:new Float32Array(16*size),normal:new Float32Array(9*size)};
    const shadow={view:new Float32Array(16*size)};
    const base=parts[0].mesh.material,material=mesh.material;
    const depth=new THREE.MeshDepthMaterial({depthPacking:THREE.RGBADepthPacking});
    bindMatrices(material,color,base);bindMatrices(depth,shadow);

    mesh.customDepthMaterial=depth;mesh.castShadow=true;mesh.receiveShadow=parts[0].mesh.receiveShadow;
    mesh.matrixAutoUpdate=false;mesh.frustumCulled=false;mesh.raycast=()=>{};
    scene.add(mesh);
    for(const p of parts)p.packed=true;
    groups.push({mesh,parts,color,shadow,actors,base,remaining:parts.length});
  }
  function consider(mesh,inView){
    if(!mesh.visible||!mesh.castShadow||mesh.material.transparent||mesh.geometry.index.count>6*1024)return;
    let p=records.get(mesh);
    const g=mesh.geometry;
    if(!p||g!==p.geometry||p.version!==g.index.version){
      p={mesh,geometry:g,version:g.index.version,packed:false,first:frame};
      records.set(mesh,p);
    }
    p.seen=frame;p.inView=inView;
    if(!p.packed&&(frame===1||frame-p.first>=8))candidates.push(p);
  }
  function attached(mesh){
    while(mesh&&mesh.visible){
      if(mesh===scene)return true;
      mesh=mesh.parent;
    }
    return false;
  }
  function submit(view,sun,shadows,hidden,frustum){
    // Pack the initial city behind the play gate. Subsequent frames add
    // at most one group, after its source meshes have stopped changing.
    while(candidates.length>=size){
      pack(candidates.splice(candidates.length-size,size));
      if(frame!==1)break;
    }
    candidates.length=0;
    if(shadows)sun.shadow.updateMatrices(sun);
    const shadowFrustum=shadows&&sun.shadow.getFrustum();
    for(let i=groups.length-1;i>=0;i--){
      const {mesh,parts,color,shadow,actors,base}=groups[i];
      // Discard sparse pages before suppressing any original draws. Live
      // parts can form a new group next frame, releasing stale GPU storage.
      if(!actors&&groups[i].remaining<size/2){
        for(const p of parts)if(p)p.packed=false;
        scene.remove(mesh);mesh.geometry.dispose();mesh.material.dispose();mesh.customDepthMaterial.dispose();
        groups.splice(i,1);
        continue;
      }
      let first=Infinity,end=0;
      let visible=false,casts=false,remaining=0;
      for(let k=0;k<parts.length;k++){
        const p=parts[k],o=k*16;
        if(!p)continue;
        const m=p.mesh;
        if(actors){
          if(m.material!==(p.material||base)||!m.material.visible||!attached(m)){
            color.view[o+15]=shadow.view[o+15]=0;
            continue;
          }
        }else if(p.seen!==frame){
          color.view[o+15]=shadow.view[o+15]=0;
          if(!m.parent||m.geometry!==p.geometry||m.geometry.index.version!==p.version||records.get(m)!==p){
            p.packed=false;parts[k]=null;
          }else remaining++;
          continue;
        }
        remaining++;
        const world=m.matrixWorld;
        if(actors||shadows)sphere.copy(m.geometry.boundingSphere).applyMatrix4(world);
        if(actors)p.inView=!m.frustumCulled||frustum.intersectsSphere(sphere);
        const inShadow=shadows&&(!m.frustumCulled||shadowFrustum.intersectsSphere(sphere));
        if(!actors&&(p.inView||inShadow)){
          first=Math.min(first,p.start);end=Math.max(end,p.end);
        }
        if(p.inView){
          visible=true;
          mv.multiplyMatrices(view.matrixWorldInverse,world).toArray(color.view,o);
          normal.getNormalMatrix(mv).toArray(color.normal,k*9);
          world.toArray(color.world,o);
        }else color.view[o+15]=0;
        if(inShadow){
          casts=true;
          mv.multiplyMatrices(sun.shadow.camera.matrixWorldInverse,world).toArray(shadow.view,o);
        }else shadow.view[o+15]=0;
        // An animated mesh can itself be a pivot. Mask only its own
        // draw in both passes so its descendants can still be rendered.
        if(m.children.length){
          p.mask=m.layers.mask;m.layers.mask=0;masked.push(p);
        }else{m.visible=false;hidden.push(m);}
      }
      groups[i].remaining=remaining;
      mesh.castShadow=casts;mesh.visible=visible||casts;
      if(!actors&&mesh.visible)mesh.geometry.setDrawRange(first,end-first);
    }
    frame++;
  }
  function restore(){
    for(const p of masked)p.mesh.layers.mask=p.mask;
    masked.length=0;
  }
  return {consider,submit,restore,addActors,addRig};
}
