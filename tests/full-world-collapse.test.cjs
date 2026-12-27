'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createRuntime} = require('./support/game-runtime.cjs');

/* Kept apart from full-world.test.cjs so the two world cooks run in parallel. */
test('demolition charges around a skyscraper footing bring the whole tower down', () => {
  const runtime = createRuntime({fullWorld: true, seed: 41});
  const result = runtime.json(String.raw`(()=>{
    const near=()=>voxelPhysics.chunks.filter(b=>Math.hypot(b.pos.x+58,b.pos.z+55)<30);
    const tiers=()=>voxelPhysics.structures.filter(s=>/Northwest Spire/.test(s.mesh.name));
    const base=tiers()[0];
    const intact=tiers().reduce((n,s)=>n+s.activeN,0);
    /* Cut the 2 m row of the ground tier: facade piers, interior columns, core. */
    const points=[];
    for(let z=0;z<base.nz;z++)for(let x=0;x<base.nx;x++){
      if(!base.alive[(3*base.nz+z)*base.nx+x])continue;
      const wall=x===0||z===0||x===base.nx-1||z===base.nz-1;
      const core=Math.abs(x+0.5-base.nx/2)<=4.5&&Math.abs(z+0.5-base.nz/2)<=4.5&&(x%3===0||z%3===0);
      if((wall&&(x%6===0||z%6===0))||(!wall&&((x%12===6&&z%12===6)||core)))
        points.push([base.origin.x+(x+0.5)*base.vs,1.75,base.origin.z+(z+0.5)*base.vs]);
    }
    for(const p of points)explode(new THREE.Vector3(...p),WEAPONS.charge.blast);
    function measure(){
      let top=0,rubble=0;
      const bodies=near();
      for(const b of bodies){top=Math.max(top,b.maxY);rubble+=b.activeN;}
      return {upperTiersStanding:tiers().slice(1).map(s=>s.activeN),top,rubble,bodies:bodies.length};
    }
    /* Up to 6 s. Released tiers never re-form and the pile only sinks and
       crushes, so stop at the first quarter second where every check passes. */
    let state,ticks=0;
    do{
      for(let i=0;i<30;i++)voxelPhysics.update(1/120);
      ticks+=30;state=measure();
    }while(ticks<720&&!(state.upperTiersStanding.every(n=>n===0)&&state.top<70&&
      state.rubble<intact*0.8&&state.bodies>40));
    return Object.assign({charges:points.length,intact,seconds:ticks/120,stats:voxelPhysics.stats()},state);
  })()`);
  assert.ok(result.charges > 100, JSON.stringify(result));
  assert.deepEqual(result.upperTiersStanding, [0, 0, 0],
    'every upper tier must lose its support and come down: ' + JSON.stringify(result));
  assert.ok(result.top < 70, 'the 87 m tower must pancake well below its height: ' + JSON.stringify(result));
  assert.ok(result.rubble < result.intact * 0.8, 'crushed storeys turn to debris: ' + JSON.stringify(result));
  assert.ok(result.bodies > 40, 'the collapse leaves a pile of rigid rubble: ' + JSON.stringify(result));
  assert.ok(result.stats.bodies <= 420 && result.stats.debris <= 4500, JSON.stringify(result.stats));
});
