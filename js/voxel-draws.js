/* Combine stable opaque surfaces without baking in their transforms.
   The original meshes stay authoritative for cuts, visibility and raycasts.
   A new geometry or a write to an existing buffer cancels its slot before
   the next draw, so active fractures use the regular chunk path immediately. */
function createVoxelDraws(renderer,scene){
  if(!renderer.capabilities||!renderer.capabilities.isWebGL2||
     !renderer.capabilities.vertexTextures)return null;

  const size=16,groups=[],candidates=[],records=new WeakMap(),masked=[];
  let frame=1;
  const mv=new THREE.Matrix4(),normal=new THREE.Matrix3(),sphere=new THREE.Sphere();

  // Large uniform arrays are copied inline into Chromium's command
  // buffer for every group, in both passes. Stream the same Float32
  // matrices once and select one row per visible group instead.
  // Each slot stores view, world, normal and shadow view (4+4+3+4 texels).
  const width=15*size,rowSize=width*4;
  const palette=new THREE.DataTexture(new Float32Array(16*rowSize),width,16,
    THREE.RGBAFormat,THREE.FloatType);
  function reserveRow(row){
    const image=palette.image;
    if(row===image.height){
      const next=new Float32Array(image.data.length+8*rowSize);
      next.set(image.data);
      image.data=next;image.height+=8;
    }
    return image.data;
  }
  function bindMatrices(material,row,base){
    material.onBeforeCompile=shader=>{
      if(base)base.onBeforeCompile(shader,renderer);
      shader.uniforms.surfaceMatrices={value:palette};
      shader.uniforms.surfaceRow=row;
      const declarations=`attribute float surface;
uniform highp sampler2D surfaceMatrices;
uniform int surfaceRow;
vec4 columnAt(int i){
  return texelFetch(surfaceMatrices,ivec2(int(surface)*15+i,surfaceRow),0);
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
      shader.vertexShader=declarations+src.replace('void main() {',`void main() {
        mat4 surfaceView=matrixAt(${base?0:11});
        if(surfaceView[3][3]==0.0){gl_Position=vec4(2.,2.,2.,1.);return;}`)
        .replace('#include <project_vertex>',
          THREE.ShaderChunk.project_vertex.replace('modelViewMatrix','surfaceView'));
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
        group[k].start=0;group[k].end=first;
      }
      geometry.setAttribute('surface',new THREE.InstancedBufferAttribute(slots,1));
      mesh.instanceColor=new THREE.InstancedBufferAttribute(colors,3);
      addGroup(mesh,group,true);
    }
  }
  function addGroup(mesh,parts,actors){
    const row={value:0};
    const base=parts[0].mesh.material,material=mesh.material;
    const depth=new THREE.MeshDepthMaterial({depthPacking:THREE.RGBADepthPacking});
    bindMatrices(material,row,base);bindMatrices(depth,row);

    mesh.customDepthMaterial=depth;mesh.castShadow=true;mesh.receiveShadow=parts[0].mesh.receiveShadow;
    mesh.matrixAutoUpdate=false;mesh.frustumCulled=false;mesh.raycast=()=>{};
    scene.add(mesh);
    for(const p of parts)p.packed=true;
    // Three r128 draws depth first, then invokes onBeforeRender for
    // the camera. Avoid processing a shadow-only span again in color.
    const group={mesh,parts,row,actors,base,remaining:parts.length,start:0,end:0};
    mesh.onBeforeRender=()=>setRange(mesh,group.start,group.end);
    groups.push(group);
  }
  function setRange(mesh,start,end){
    if(mesh.isInstancedMesh)mesh.count=end;
    else mesh.geometry.setDrawRange(start,end-start);
  }
  function consider(mesh,inView){
    if(!mesh.visible||!mesh.castShadow||mesh.material.transparent||mesh.geometry.index.count>6*2048)return;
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
    let rows=0;
    for(let i=groups.length-1;i>=0;i--){
      const {mesh,parts,row,actors,base}=groups[i];
      // Discard sparse pages before suppressing any original draws. Live
      // parts can form a new group next frame, releasing stale GPU storage.
      if(!actors&&groups[i].remaining<size/2){
        for(const p of parts)if(p)p.packed=false;
        scene.remove(mesh);mesh.geometry.dispose();mesh.material.dispose();mesh.customDepthMaterial.dispose();
        groups.splice(i,1);
        continue;
      }
      const data=reserveRow(rows);
      row.value=rows;
      let first=Infinity,end=0,shadowFirst=Infinity,shadowEnd=0,remaining=0;
      for(let k=0;k<parts.length;k++){
        const p=parts[k],o=rows*rowSize+k*60;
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
        if(actors||shadows)sphere.copy(m.geometry.boundingSphere).applyMatrix4(world);
        if(actors)p.inView=!m.frustumCulled||frustum.intersectsSphere(sphere);
        const inShadow=shadows&&(!m.frustumCulled||shadowFrustum.intersectsSphere(sphere));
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
      rows++;
      groups[i].start=end?first:0;groups[i].end=end;
      if(mesh.castShadow)setRange(mesh,shadowFirst,shadowEnd);
    }
    if(rows)palette.needsUpdate=true;
    frame++;
  }
  function restore(){
    for(const p of masked)p.mesh.layers.mask=p.mask;
    masked.length=0;
  }
  return {consider,submit,restore,addActors,addRig};
}
