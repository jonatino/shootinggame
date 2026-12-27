'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {openGamePage}=require('./support/browser-runtime.cjs');

test('batched voxel surfaces and actor pivots match individual color and shadow draws',async t=>{
  const runtime=await openGamePage({seed:8150});
  try{
    const result=await runtime.page.evaluate(()=>{
      __browserGameTest.pause();
      const world=new THREE.Scene(),draws=createVoxelDraws(renderer,world);
      if(!draws)return {safety:__browserInputSafety.state()};
      const engine=createVoxelDestructionEngine({THREE,scene:world});
      const light=new THREE.DirectionalLight(0xffffff,1);
      light.position.set(3,8,4);light.castShadow=true;
      const floor=new THREE.Mesh(new THREE.PlaneGeometry(15,15),new THREE.MeshLambertMaterial());
      floor.rotation.x=-Math.PI/2;floor.receiveShadow=true;
      world.add(light,floor,new THREE.AmbientLight(0xffffff,0.35));
      const view=new THREE.OrthographicCamera(-5,5,2.8,-2.8,0.1,40);
      view.position.set(0,6,10);view.lookAt(0,0.5,0);view.updateMatrixWorld();
      const frustum=new THREE.Frustum().setFromProjectionMatrix(
        new THREE.Matrix4().multiplyMatrices(view.projectionMatrix,view.matrixWorldInverse));
      const blocks=[];
      for(let i=0;i<16;i++)blocks.push(engine.registerBuilding({
        x:i%4*1.4-2.1,y:0.5,z:Math.floor(i/4)*1.3-1.95,width:1,height:1,depth:1,
        voxelSize:0.25,materialKind:'brick',shape:'solid',simulateLoads:false
      }));
      const actor=dummies[0],material=actorVoxelMaterial.clone();
      // Give the isolated scene its own lighting uniforms.
      for(const m of actor.voxelMeshes)m.material=material;
      actor.group.position.set(3.6,0,0);world.add(actor.group);
      // One colored parent also drives a transparent child. Only the
      // parent draw should disappear while its layer is masked.
      const rig=new THREE.Group(),parts=[];
      rig.position.set(-3.65,0.4,0);world.add(rig);
      for(const color of [0xaa3311,0x44aa88,0x335599,0xeeee33]){
        const m=new THREE.Mesh(new THREE.BoxGeometry(0.5,0.5,0.5),
          new THREE.MeshLambertMaterial({color}));
        m.castShadow=true;m.receiveShadow=true;m.position.y=parts.length*0.6;
        parts.push(m);rig.add(m);
      }
      const lens=new THREE.Mesh(new THREE.BoxGeometry(0.35,0.35,0.15),
        new THREE.MeshPhongMaterial({transparent:true,opacity:0.5}));
      lens.position.z=0.35;parts[0].add(lens);
      // Force the matrix texture to grow, then reuse rows when whole
      // groups leave the view. A stale row would move an unrelated rig.
      const extras=[];
      for(let i=0;i<17;i++){
        const group=new THREE.Group();
        group.position.set((i-8)*0.4,1.9,-0.4);
        for(let j=0;j<3;j++){
          const part=parts[j+1].clone();
          part.position.set(0,j*0.16,0);
          part.scale.setScalar(0.24);
          group.add(part);
        }
        world.add(group);extras.push(group);
      }
      const originals=new Set(world.children);
      for(const group of extras)draws.addRig(group);
      draws.addRig(rig);
      draws.addActors([actor]);
      const w=480,h=270,target=new THREE.WebGLRenderTarget(w,h);
      renderer.setRenderTarget(target);
      const actual=new Uint8Array(w*h*4),reference=new Uint8Array(actual.length);
      const capture=pixels=>{
        renderer.render(world,view);
        renderer.readRenderTargetPixels(target,0,0,w,h,pixels);
        return renderer.info.render.calls;
      };
      const compare=()=>{
        world.updateMatrixWorld(true);
        const hidden=[];
        for(const b of blocks)for(const m of b.inner.children)draws.consider(m,true);
        draws.submit(view,light,renderer.shadowMap.enabled,hidden,frustum);
        if(parts[0].layers.mask!==0||!lens.visible)throw Error('lost the pivot or its child');
        const packed=capture(actual);
        draws.restore();
        if(parts[0].layers.mask!==1)throw Error('render layer not restored');
        for(const m of hidden)m.visible=true;
        for(const m of world.children)if(!originals.has(m))m.visible=false;
        const plain=capture(reference);
        let errors=0;
        for(let i=0;i<reference.length;i++)if(Math.abs(actual[i]-reference[i])>1)errors++;
        return {packed,plain,errors};
      };
      const frames=[compare()];
      blocks[0].mesh.rotation.y=0.4;blocks[0].mesh.updateMatrix();
      blocks[1].inner.children[0].visible=false;
      actor.parts.rightArm.rotation.z=1.3;
      rig.rotation.y=0.6;parts[2].visible=false;
      for(let i=0;i<extras.length;i+=2)extras[i].visible=false;
      parts[3].material=new THREE.MeshLambertMaterial({transparent:true,opacity:0.4});
      engine.carveSphere(blocks[2].origin.clone().add(new THREE.Vector3(0.375,0.875,0.875)),
        0.16,{power:1.2,only:blocks[2],noise:0});
      engine.syncVisuals();
      frames.push(compare());
      blocks[1].inner.children[0].visible=true;
      actor.group.visible=false;
      renderer.shadowMap.enabled=false;
      frames.push(compare());
      renderer.setRenderTarget(null);target.dispose();
      return {frames,safety:__browserInputSafety.state()};
    });
    assert.equal(result.safety.requests,0);
    assert.equal(result.safety.nativeLocked,false);
    assert.deepEqual(runtime.errors,[]);
    if(!result.frames)return t.skip('WebGL2 vertex textures unavailable');
    for(const frame of result.frames){
      assert.ok(frame.packed<frame.plain,JSON.stringify(frame));
      assert.equal(frame.errors,0,JSON.stringify(frame));
    }
  }finally{await runtime.close();}
});

test('consecutive tracer, spark and dust draws preserve blending across transparent objects',async t=>{
  const rt=await openGamePage({seed:8151});
  try{
    const data=await rt.page.evaluate(()=>{
      __browserGameTest.pause();
      const world=new THREE.Scene(),draws=createVoxelDraws(renderer,world);
      if(!draws)return null;
      const view=new THREE.PerspectiveCamera(55,16/9,0.1,50);
      view.position.set(0,0,5);view.updateMatrixWorld();
      const projection=new THREE.Matrix4().multiplyMatrices(view.projectionMatrix,view.matrixWorldInverse);
      const frustum=new THREE.Frustum().setFromProjectionMatrix(projection);
      world.add(new THREE.AmbientLight(0xffffff,0.4));
      const lamp=new THREE.PointLight(0xffffaa,1,15);
      lamp.position.set(1,1,3);world.add(lamp);
      const particles=[];
      for(let i=0;i<32;i++){
        const kind=['smoke','spark','tracer','enemyTracer'][i>>3];
        const m=kind==='smoke'?makeParticleMesh(geoSmoke,'smoke',0x776d61):acquireBulletEffect(kind);
        m.position.set((i%4-1.5)*0.12,(i%7-3)*0.08,(i-16)*0.08);
        m.rotation.z=i*0.2;
        m.scale.setScalar(1+i%3*0.15);m.material.opacity=0.11+(i%7)*0.06;
        particles.push(m);world.add(m);
      }
      const pane=new THREE.Mesh(new THREE.PlaneGeometry(3,2),
        new THREE.MeshBasicMaterial({color:0x2277aa,transparent:true,opacity:0.45,depthWrite:false}));
      pane.position.z=-1;world.add(pane);
      const target=new THREE.WebGLRenderTarget(480,270);
      const plain=new Uint8Array(480*270*4),packed=new Uint8Array(plain.length);
      renderer.setRenderTarget(target);
      const capture=pixels=>{
        renderer.render(world,view);
        renderer.readRenderTargetPixels(target,0,0,480,270,pixels);
        return renderer.info.render.calls;
      };
      const compare=()=>{
        const original=capture(plain),hidden=[];
        world.autoUpdate=false;
        draws.submitEffects(view,projection,frustum,hidden);
        const grouped=capture(packed);
        draws.restore();
        for(const m of hidden)m.visible=true;
        world.autoUpdate=true;
        let errors=0,peak=0;
        for(let i=0;i<packed.length;i++){
          const d=Math.abs(plain[i]-packed[i]);
          if(d>1)errors++;
          peak=Math.max(peak,d);
        }
        return {original,grouped,errors,peak};
      };
      const frames=[compare()];
      pane.position.z=0.44;particles[11].visible=false;
      particles[8].position.set(15,0,0);particles[3].material.opacity=0.55;
      frames.push(compare());
      target.dispose();renderer.setRenderTarget(null);
      return {frames,safety:__browserInputSafety.state()};
    });
    assert.deepEqual(rt.errors,[]);
    if(!data)return t.skip('WebGL2 vertex textures unavailable');
    assert.equal(data.safety.requests,0);assert.equal(data.safety.nativeLocked,false);
    for(const f of data.frames){
      assert.ok(f.grouped<f.original/2,JSON.stringify(f));
      assert.equal(f.errors,0,JSON.stringify(f));
    }
  }finally{await rt.close();}
});
