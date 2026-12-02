const test=require('node:test');
const assert=require('node:assert/strict');
const {Packer,Item}=require('../packer');

function solve(counts,scale=1,reverse=false){
 const specs=[[16,8,29],[13,6,29],[6,6,29]];
 const items=specs.flatMap(([w,h,d],t)=>Array.from({length:counts[t]},(_,i)=>new Item(`${t}#${i}`,`renamed-${t}`,w*scale,h*scale,d*scale)));
 if(reverse)items.reverse();
 const p=new Packer(40*scale,50*scale,60*scale);
 p.pack(items,{supportRatio:.5,layerTaskMs:10000,timeBudgetMs:500});
 assert.equal(p.items.length,items.length);
 assert.equal(new Set(p.items.map(i=>i.id)).size,items.length);
 assert.equal(Packer.validatePackingResult(p.items,40*scale,50*scale,60*scale,true,.5).valid,true);
 return p;
}

test('45, 48 and 49 items pack from empty without an incumbent layout',()=>{
 for(const q of [[9,24,12],[11,24,13],[11,24,14]])solve(q);
});
test('49-item search survives uniform scaling, renamed products and input reversal',()=>{
 solve([11,24,14],.5,true);
 solve([11,24,14],2,true);
});
test('nearby quantities also use the general search',()=>{
 for(const q of [[10,24,13],[11,23,14],[9,22,13]])solve(q);
});
test('layer quantities are not restricted to average and mirrored layers are deduplicated',()=>{
 const p=new Packer(10,10,20);
 const types=[{key:'a',w2d:2,h2d:2,qty:8}];
 const parts=p.getPartitions(types,2,10,10);
 assert(parts.some(l=>l[0].a===0&&l[1].a===8));
 const keys=parts.map(l=>JSON.stringify(l.map(x=>x.a).sort((a,b)=>a-b)));
 assert.equal(new Set(keys).size,keys.length);
});
test('a stopped 2D search reports a limit rather than claiming no solution',()=>{
 const p=new Packer(40,50,60);
 const result=p.solve2D(40,50,[{key:'a',w2d:16,h2d:8,rot3d_0:0,rot3d_2:2}],true,.5,performance.now()-1);
 assert.equal(result.status,'time_limit');assert.equal(result.success,false);
});
