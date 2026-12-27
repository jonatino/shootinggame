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
      const originals=new Set(world.children);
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
        const packed=capture(actual);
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
    if(!result.frames)return t.skip('WebGL2 matrix arrays unavailable');
    for(const frame of result.frames){
      assert.ok(frame.packed<frame.plain,JSON.stringify(frame));
      assert.equal(frame.errors,0,JSON.stringify(frame));
    }
  }finally{await runtime.close();}
});
