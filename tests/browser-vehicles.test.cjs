'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const {openGamePage}=require('./support/browser-runtime.cjs');

test('vehicle fleet renders and E enters and exits through guarded browser input',async()=>{
  const runtime=await openGamePage({reference:true,seed:1706});
  try{
    await runtime.page.setViewportSize({width:1280,height:720});
    const result=await runtime.page.evaluate(()=>{
      __browserGameTest.pause();__browserGameTest.placePlayer({x:6,y:0,z:20});
      const fleet=vehicles.map(v=>v.type);
      started=true;
      window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyE',key:'e'}));
      window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyE',key:'e'}));
      started=false;
      __browserGameTest.step(2);
      const entered=player.mode==='vehicle'&&guy.visible&&!gunGroup.visible;
      const hint=vehicleHint();
      started=true;
      window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyE',key:'e'}));
      window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyE',key:'e'}));
      started=false;__browserGameTest.step(2);
      const exited=player.mode==='ground'&&guy.visible&&gunGroup.visible&&guy.scale.x===1;
      document.getElementById('load').style.display='none';
      document.getElementById('start').style.display='none';
      camera.position.set(27,13,34);camera.lookAt(10,0.6,21);
      renderer.render(scene,camera);
      return {fleet,entered,exited,hint,nativeLock:document.pointerLockElement!==null};
    });
    assert.deepEqual(result.fleet,['car','truck','warthog','humvee','bradley','abrams','blackhawk','f35']);
    assert.equal(result.entered,true);assert.equal(result.exited,true);
    assert.match(result.hint,/CAR.*km\/h/);assert.equal(result.nativeLock,false);
    assert.deepEqual(runtime.errors,[]);
    fs.mkdirSync(path.resolve(__dirname,'../test-results'),{recursive:true});
    await runtime.page.screenshot({path:path.resolve(__dirname,'../test-results/vehicles.png')});
    await runtime.page.evaluate(()=>{
      drivenVehicle=vehicles.find(v=>v.type==='warthog');player.mode='vehicle';
      __browserGameTest.step(1);
      const p=drivenVehicle.mesh.position;
      camera.position.copy(p).add(V(-4,3,-5));camera.lookAt(p.clone().add(V(0,0.6,0)));
      renderer.render(scene,camera);
    });
    await runtime.page.screenshot({path:path.resolve(__dirname,'../test-results/vehicle-driver.png')});
    await runtime.page.evaluate(()=>{
      drivenVehicle=vehicles.find(v=>v.type==='blackhawk');player.mode='vehicle';
      __browserGameTest.step(1);
      camera.position.set(23,35,96);camera.lookAt(7,0.5,53);renderer.render(scene,camera);
    });
    await runtime.page.screenshot({path:path.resolve(__dirname,'../test-results/military-fleet.png')});
    await runtime.page.addStyleTag({content:'#ctl,#stats,#hint,#cross,#perf,#kills{display:none!important}'});
    for(const type of ['humvee','bradley','abrams','blackhawk','f35']){
      await runtime.page.evaluate(type=>{
        const v=vehicles.find(v=>v.type===type);drivenVehicle=v;player.mode='vehicle';
        __browserGameTest.step(1);const p=v.mesh.position;
        camera.position.copy(p).add(V(-6,3.7,-7));camera.lookAt(p.clone().add(V(0,0.4,0)));renderer.render(scene,camera);
      },type);
      await runtime.page.screenshot({path:path.resolve(__dirname,'../test-results/military-'+type+'.png')});
    }
  }finally{await runtime.close();}
});
