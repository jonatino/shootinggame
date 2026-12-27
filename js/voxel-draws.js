/* Combine stable opaque surfaces without baking in their transforms.
   The original meshes stay authoritative for cuts, visibility and raycasts.
   A new geometry or a write to an existing buffer cancels its slot before
   the next draw, so active fractures use the regular chunk path immediately. */
function createVoxelDraws(renderer,scene){
  if(!renderer.capabilities||!renderer.capabilities.isWebGL2||
     !renderer.capabilities.vertexTextures)return null;

  const size=16,groups=[],candidates=[],large=[],records=new WeakMap(),masked=[];
  let frame=1;
  const mv=new THREE.Matrix4(),normal=new THREE.Matrix3(),sphere=new THREE.Sphere();

  // Each part needs 15 texels for view, world, normal and shadow view.
  // Pack visible groups end to end. Small rigs and large facades often
  // use only a fraction of a row. Rotate the GPU textures so a new
  // upload needn't overwrite one still being sampled by an earlier draw.
  const width=15*size,rowSize=width*4;
  let matrices=new Float32Array(16*rowSize);
  const palettes=Array.from({length:3},()=>new THREE.DataTexture(
    matrices,width,16,THREE.RGBAFormat,THREE.FloatType));
  const paletteUniform={value:palettes[0]};
  function reserveSlots(end){
    if(end*60>matrices.length){
      const next=new Float32Array(matrices.length*2);
      next.set(matrices);
      matrices=next;
    }
    return matrices;
  }
  function uploadSlots(slots){
    const palette=palettes[frame%palettes.length];
    const rows=Math.ceil(slots/size);
    const image=palette.image;
    if(image.height!==rows||image.data.buffer!==matrices.buffer){
      image.data=matrices.subarray(0,rows*rowSize);
      image.height=rows;
    }
    palette.needsUpdate=true;
    paletteUniform.value=palette;
  }
  // Three r128 rebinds every attribute for every InstancedMesh draw
  // because the instance buffers can vary by object. Our batches own
  // their geometry and buffers, so they can reuse the vertex bindings.
  // Split matrices into four attributes for Three's instancing chunks.
  const instanceColumns=`#define USE_INSTANCING
attribute vec4 pivot0, pivot1, pivot2, pivot3;
#define instanceMatrix mat4(pivot0,pivot1,pivot2,pivot3)
`;
  function instanceTransforms(geometry,count){
    const transforms=new THREE.InstancedInterleavedBuffer(new Float32Array(count*16),16);
    for(let i=0;i<4;i++)
      geometry.setAttribute('pivot'+i,new THREE.InterleavedBufferAttribute(transforms,4,i*4));
    geometry.instanceCount=count;
    return transforms;
  }
  function bindMatrices(material,baseSlot,base,instanced){
    material.onBeforeCompile=shader=>{
      if(base)base.onBeforeCompile(shader,renderer);
      shader.uniforms.surfaceMatrices=paletteUniform;
      shader.uniforms.surfaceBase=baseSlot;
      const declarations=`attribute float surface;
uniform highp sampler2D surfaceMatrices;
uniform int surfaceBase;
vec4 columnAt(int i){
  int slot=surfaceBase+int(surface);
  return texelFetch(surfaceMatrices,ivec2((slot%${size})*15+i,slot/${size}),0);
}
mat4 matrixAt(int i){
  return mat4(columnAt(i),columnAt(i+1),columnAt(i+2),columnAt(i+3));
}
`;
      let src=shader.vertexShader;
      if(base){
        src=src.replace('#include <defaultnormal_vertex>',
          THREE.ShaderChunk.defaultnormal_vertex.replace('normalMatrix',
            'mat3(columnAt(8).xyz,columnAt(9).xyz,columnAt(10).xyz)'))
          .replace('#include <worldpos_vertex>',
            THREE.ShaderChunk.worldpos_vertex.replace('modelMatrix','matrixAt(4)'));
      }
      shader.vertexShader=(instanced?instanceColumns:'')+declarations+src.replace('void main() {',`void main() {
        mat4 surfaceView=matrixAt(${base?0:11});
        if(surfaceView[3][3]==0.0){gl_Position=vec4(2.,2.,2.,1.);return;}`)
        .replace('#include <project_vertex>',
          THREE.ShaderChunk.project_vertex.replace('modelViewMatrix','surfaceView'));
    };
    const prefix=instanced?'pivot-':'surface-';
    material.customProgramCacheKey=()=>prefix+(base?base.type+'-'+base.customProgramCacheKey():'depth');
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
    const mesh=new THREE.Mesh(g,material);
    // The original large surfaces draw before the ground. Preserve
    // that depth tie at the foot of a wall even with a newer material.
    if(parts[0].large)mesh.renderOrder=-1;
    addGroup(mesh,parts,rig);
  }
  // The character, pickups and civilian vehicles use rigid parts with solid colors.
  // Draw matching material settings together, retaining independent poses,
  // weapon visibility, camera fades and shadow reception.
  function addRig(...roots){
    const sets=new Map();
    for(const root of roots)root.traverse(mesh=>{
      const m=mesh.material,g=mesh.geometry;
      if(!mesh.isMesh||mesh.isInstancedMesh||!g.index||
         !m.visible||m.transparent||m.map||m.vertexColors||m.side!==THREE.FrontSide||
         !(m.isMeshLambertMaterial||m.isMeshPhongMaterial))return;
      if(!g.boundingSphere)g.computeBoundingSphere();
      const key=[m.type,mesh.receiveShadow,m.shininess,m.specular&&m.specular.getHex()].join('/');
      let parts=sets.get(key);
      if(!parts){parts=[];sets.set(key,parts);}
      // The debris distance pass toggles the chassis flags after
      // registration. Keep its original rig shadow just as before.
      parts.push({mesh,geometry:g,material:m,chassis:!!mesh.userData.vehicle&&mesh.castShadow});
    });
    for(const parts of sets.values()){
      while(parts.length>=3)pack(parts.splice(0,size),true);
    }
  }
  // Actor limbs and voxel wheels have immutable instance transforms and colors.
  // Copy these once. Only the pivot matrices change when walking or
  // detaching a limb, and the original instances still handle hits.
  function addActors(actors){
    const parts=[];
    for(const actor of actors)for(const mesh of actor.voxelMeshes)parts.push({mesh});
    packInstances(parts);
  }
  function addVehicle(root){
    // Military parts at the same resolution use identical voxel cubes.
    // Keep glazing and animated track belts on their own draws. Tracks
    // rewrite their instance matrices as they move around the suspension.
    const sets=new Map();
    root.traverse(mesh=>{
      if(!mesh.isInstancedMesh||!mesh.userData.militaryVoxels||mesh.material.transparent||
         mesh.instanceMatrix.usage!==THREE.StaticDrawUsage)return;
      const step=mesh.userData.voxelSize;
      let parts=sets.get(step);
      if(!parts){parts=[];sets.set(step,parts);}
      parts.push({mesh,material:mesh.material});
    });
    for(const parts of sets.values())if(parts.length>1)packInstances(parts);
  }
  function packInstances(parts){
    while(parts.length){
      const group=parts.splice(0,size);
      const count=group.reduce((n,p)=>n+p.mesh.count,0);
      const base=group[0].mesh,geometry=new THREE.InstancedBufferGeometry().copy(base.geometry);
      const mesh=new THREE.Mesh(geometry,base.material.clone());
      const transforms=instanceTransforms(geometry,count);
      const colors=new Float32Array(count*3),slots=new Uint8Array(count);
      let first=0;
      for(let k=0;k<group.length;k++){
        const m=group[k].mesh;
        transforms.array.set(m.instanceMatrix.array.subarray(0,m.count*16),first*16);
        colors.set(m.instanceColor.array.subarray(0,m.count*3),first*3);
        slots.fill(k,first,first+m.count);first+=m.count;
        group[k].start=0;group[k].end=first;
      }
      geometry.setAttribute('surface',new THREE.InstancedBufferAttribute(slots,1));
      geometry.setAttribute('color',new THREE.InstancedBufferAttribute(colors,3));
      mesh.material.vertexColors=true;
      addGroup(mesh,group,true);
    }
  }
  function addGroup(mesh,parts,actors){
    const baseSlot={value:0};
    const base=parts[0].mesh.material,material=mesh.material;
    const depth=new THREE.MeshDepthMaterial({depthPacking:THREE.RGBADepthPacking});
    const instanced=mesh.geometry.isInstancedBufferGeometry;
    bindMatrices(material,baseSlot,base,instanced);bindMatrices(depth,baseSlot,null,instanced);

    mesh.customDepthMaterial=depth;mesh.castShadow=true;mesh.receiveShadow=parts[0].mesh.receiveShadow;
    mesh.matrixAutoUpdate=false;mesh.frustumCulled=false;mesh.raycast=()=>{};
    scene.add(mesh);
    for(const p of parts)p.packed=true;
    // Three r128 draws depth first, then invokes onBeforeRender for
    // the camera. Avoid processing a shadow-only span again in color.
    const group={mesh,parts,baseSlot,actors,base,remaining:parts.length,start:0,end:0};
    mesh.onBeforeRender=()=>setRange(mesh,group.start,group.end);
    groups.push(group);
  }
  function setRange(mesh,start,end){
    if(mesh.geometry.isInstancedBufferGeometry)mesh.geometry.instanceCount=end;
    else mesh.geometry.setDrawRange(start,end-start);
  }
  function consider(mesh,inView,worldSphere){
    if(!mesh.visible||!mesh.castShadow||mesh.material.transparent)return;
    let p=records.get(mesh);
    const g=mesh.geometry;
    const big=g.index.count>6*2048;
    if(big&&frame>2&&(!p||!p.packed))return;
    if(!p||g!==p.geometry||p.version!==g.index.version){
      p={mesh,geometry:g,version:g.index.version,packed:false,first:frame,large:big};
      records.set(mesh,p);
    }
    p.seen=frame;p.inView=inView;p.worldSphere=worldSphere;
    if(p.packed)return;
    if(big){
      if(frame<=2)large.push(p);
    }else if(frame===1||frame-p.first>=8)candidates.push(p);
  }
  function attached(mesh){
    while(mesh&&mesh.visible){
      if(mesh===scene)return true;
      mesh=mesh.parent;
    }
    return false;
  }
  function submit(view,sun,shadows,hidden,frustum){
    // Load the large facades on the initial camera and city passes.
    // Small groups bound the extra vertex span when only part of a
    // facade is visible. Never copy a large cut during live play.
    while(large.length>=4)pack(large.splice(large.length-4,4));
    large.length=0;
    // Pack the initial city behind the play gate. Subsequent frames add
    // at most one group, after its source meshes have stopped changing.
    while(candidates.length>=size){
      pack(candidates.splice(candidates.length-size,size));
      if(frame!==1)break;
    }
    candidates.length=0;
    if(shadows)sun.shadow.updateMatrices(sun);
    const shadowFrustum=shadows&&sun.shadow.getFrustum();
    let slots=0;
    for(let i=groups.length-1;i>=0;i--){
      const {mesh,parts,baseSlot,actors,base}=groups[i];
      // Discard sparse pages before suppressing any original draws. Live
      // parts can form a new group next frame, releasing stale GPU storage.
      if(!actors&&groups[i].remaining<parts.length/2){
        for(const p of parts)if(p)p.packed=false;
        scene.remove(mesh);mesh.geometry.dispose();mesh.material.dispose();mesh.customDepthMaterial.dispose();
        groups.splice(i,1);
        continue;
      }
      const data=reserveSlots(slots+parts.length);
      baseSlot.value=slots;
      let first=Infinity,end=0,shadowFirst=Infinity,shadowEnd=0,remaining=0;
      for(let k=0;k<parts.length;k++){
        const p=parts[k],o=(slots+k)*60;
        // A zero bottom-right entry masks the slot independently in each pass.
        data[o+15]=data[o+59]=0;
        if(!p)continue;
        const m=p.mesh;
        if(actors){
          if(m.material!==(p.material||base)||!m.material.visible||!attached(m)){
            continue;
          }
        }else if(p.seen!==frame){
          if(!m.parent||m.geometry!==p.geometry||m.geometry.index.version!==p.version||records.get(m)!==p){
            p.packed=false;parts[k]=null;
          }else remaining++;
          continue;
        }
        remaining++;
        const world=m.matrixWorld;
        const bounds=p.worldSphere||sphere.copy(m.geometry.boundingSphere).applyMatrix4(world);
        if(actors)p.inView=!m.frustumCulled||frustum.intersectsSphere(bounds);
        const inShadow=shadows&&(m.castShadow||p.chassis)&&(!m.frustumCulled||shadowFrustum.intersectsSphere(bounds));
        if(p.inView){
          first=Math.min(first,p.start);end=Math.max(end,p.end);
          mv.multiplyMatrices(view.matrixWorldInverse,world).toArray(data,o);
          world.toArray(data,o+16);
          const n=normal.getNormalMatrix(mv).elements;
          for(let j=0;j<3;j++){
            const off=o+32+j*4;
            data[off]=n[j*3];data[off+1]=n[j*3+1];data[off+2]=n[j*3+2];
          }
        }
        if(inShadow){
          shadowFirst=Math.min(shadowFirst,p.start);shadowEnd=Math.max(shadowEnd,p.end);
          mv.multiplyMatrices(sun.shadow.camera.matrixWorldInverse,world).toArray(data,o+44);
        }
        // An animated mesh can itself be a pivot. Mask only its own
        // draw in both passes so its descendants can still be rendered.
        if(m.children.length){
          p.mask=m.layers.mask;m.layers.mask=0;masked.push(p);
        }else{m.visible=false;hidden.push(m);}
      }
      groups[i].remaining=remaining;
      mesh.castShadow=shadowEnd>0;mesh.visible=end>0||mesh.castShadow;
      if(!mesh.visible)continue;
      slots+=parts.length;
      groups[i].start=end?first:0;groups[i].end=end;
      if(mesh.castShadow)setRange(mesh,shadowFirst,shadowEnd);
    }
    if(slots)uploadSlots(slots);
    frame++;
  }
  // Collect consecutive runs in Three's back-to-front order. Unrelated
  // transparent meshes (including faded walls) split runs. All three
  // effects are unshadowed scene children with their own colour and fade.
  const effectRuns=new Map(),transparent=[],depthPoint=new THREE.Vector3();
  const batchSize=32;
  function effectBatch(source){
    const g=new THREE.InstancedBufferGeometry().copy(source.geometry),material=source.material.clone();
    const transforms=instanceTransforms(g,batchSize).setUsage(THREE.DynamicDrawUsage);
    const color=new THREE.InstancedBufferAttribute(new Float32Array(4*batchSize),4);
    g.setAttribute('effectColor',color.setUsage(THREE.DynamicDrawUsage));
    const lit=material.isMeshLambertMaterial;
    const normals=lit?new THREE.InstancedInterleavedBuffer(new Float32Array(9*batchSize),9):null;
    if(lit){
      normals.setUsage(THREE.DynamicDrawUsage);
      for(let i=0;i<3;i++)g.setAttribute('effectN'+i,new THREE.InterleavedBufferAttribute(normals,3,i*3));
    }
    material.color.setHex(0xffffff);material.opacity=1;
    material.onBeforeCompile=shader=>{
      // Upload the original model-view and normal matrices. Multiplying
      // the view in the shader instead loses precision on distant shots.
      shader.vertexShader=instanceColumns+'attribute vec4 effectColor; flat varying vec4 tint;\n'+
        (lit?'attribute vec3 effectN0,effectN1,effectN2;\n':'')+shader.vertexShader
        .replace('#include <defaultnormal_vertex>',
          'vec3 transformedNormal=mat3(effectN0,effectN1,effectN2)*objectNormal;')
        .replace('#include <project_vertex>',`
          tint=effectColor;
          vec4 mvPosition=instanceMatrix*vec4(transformed,1.0);
          gl_Position=projectionMatrix*mvPosition;`);
      shader.fragmentShader='flat varying vec4 tint;\n'+shader.fragmentShader
        .replace('#include <color_fragment>','diffuseColor*=tint;');
    };
    const mesh=new THREE.Mesh(g,material);
    mesh.frustumCulled=false;mesh.matrixAutoUpdate=false;mesh.raycast=()=>{};
    scene.add(mesh);
    return {mesh,transforms,normals,color};
  }
  // Let the offscreen city pass compile each variant and allocate its
  // instance buffers. No live effect is spawned during loading.
  function primeEffect(source){
    const first=effectBatch(source);
    first.mesh.geometry.instanceCount=0;
    effectRuns.set(source.geometry,{used:1,batches:[first]});
  }
  function effectOrder(a,b){return b.depth-a.depth||a.mesh.id-b.mesh.id;}
  function submitEffects(view,projection,frustum,hidden){
    let n=0;
    function collect(m){
      if(!m.visible)return;
      // Intact voxel surfaces are opaque. Their glass draws later at
      // renderOrder 2. Only camera-faded walls can interrupt this pass.
      if(m.userData.voxelBody&&!m.userData.voxelBody.faded)return;
      if(m.material&&m.material.transparent&&m.material.visible&&!m.renderOrder){
        const kind=m.userData.bulletEffectKind||m.userData.particleMaterialKind;
        const effect=m.parent===scene&&(kind==='smoke'||kind==='spark'||kind==='tracer'||kind==='enemyTracer');
        if(!effect||(!m.frustumCulled||frustum.intersectsObject(m))){
          const item=transparent[n]||(transparent[n]={});
          item.mesh=m;item.effect=effect;
          item.depth=depthPoint.setFromMatrixPosition(m.matrixWorld).applyMatrix4(projection).z;
          n++;
        }
      }
      for(let i=0;i<m.children.length;i++)collect(m.children[i]);
    }
    collect(scene);
    transparent.length=n;
    transparent.sort(effectOrder);
    for(let i=0;i<n;){
      const first=transparent[i++];if(!first.effect)continue;
      const start=i-1,source=first.mesh;
      while(i<n&&i-start<batchSize&&transparent[i].effect&&transparent[i].mesh.geometry===source.geometry)i++;
      // A tie at a boundary depends on the original object ids.
      if(i-start<3||(start&&transparent[start-1].depth===first.depth)||
         (i<n&&transparent[i-1].depth===transparent[i].depth))continue;
      let pool=effectRuns.get(source.geometry);
      if(!pool){pool={used:0,batches:[]};effectRuns.set(source.geometry,pool);}
      if(pool.used===pool.batches.length)pool.batches.push(effectBatch(source));
      const {mesh,transforms,normals,color}=pool.batches[pool.used++],count=i-start;
      mesh.visible=true;mesh.geometry.instanceCount=count;mesh.matrixWorld.copy(source.matrixWorld);
      for(let j=start;j<i;j++){
        const m=transparent[j].mesh,k=j-start,{r,g,b}=m.material.color;
        mv.multiplyMatrices(view.matrixWorldInverse,m.matrixWorld);
        mv.toArray(transforms.array,k*16);
        color.setXYZW(k,r,g,b,m.material.opacity);
        if(normals)normal.getNormalMatrix(mv).toArray(normals.array,k*9);
        m.visible=false;hidden.push(m);
      }
      transforms.updateRange.count=count*16;
      color.updateRange.count=count*4;
      transforms.needsUpdate=color.needsUpdate=true;
      if(normals){normals.updateRange.count=count*9;normals.needsUpdate=true;}
    }
    // Pooled records must not retain detached dust or obsolete chunk grids.
    for(const item of transparent)item.mesh=null;
  }
  function restore(){
    for(const pool of effectRuns.values()){
      while(pool.used)pool.batches[--pool.used].mesh.visible=false;
    }
    for(const p of masked)p.mesh.layers.mask=p.mask;
    masked.length=0;
  }
  return {consider,submit,primeEffect,submitEffects,restore,addActors,addRig,addVehicle};
}
