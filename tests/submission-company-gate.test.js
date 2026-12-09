const {test}=require('node:test');const assert=require('node:assert/strict');
const {create}=require('../content/submission-company-gate');
const tick=()=>new Promise(r=>setImmediate(r));
const event=()=>({prevented:false,stopped:false,preventDefault(){this.prevented=true;},stopImmediatePropagation(){this.stopped=true;}});
test('blocks until a fresh decision, then lets the click and its form submit pass exactly once',async()=>{
 let resolve,calls=0,replayed=0;const action={},form={};
 const gate=create({check:()=>{calls++;return new Promise(r=>resolve=r);},fingerprint:()=> 'job-a',blocked:assert.fail});
 const e=event();assert.equal(gate.intercept(e,{action,form,kind:'click',replay:()=>replayed++}),false);assert.equal(e.prevented,true);assert.equal(e.stopped,true);
 gate.intercept(event(),{action,form,kind:'click',replay:()=>replayed++});assert.equal(calls,1);
 resolve({success:true,can_apply:true});await tick();assert.equal(replayed,1);
 assert.equal(gate.intercept(event(),{action,form,kind:'click',replay:assert.fail}),true);
 assert.equal(gate.intercept(event(),{form,kind:'submit',replay:assert.fail}),true);
});
test('does not replay a cooldown block, including overrides',async()=>{
 let replay=0;const messages=[];const gate=create({check:async()=>({success:false,can_apply:false,error:'Company cooldown'}),fingerprint:()=> 'a',blocked:m=>messages.push(m)});
 gate.intercept(event(),{action:{},kind:'click',replay:()=>replay++});await tick();await gate.run(()=>replay++);
 assert.equal(replay,0);assert.equal(messages.length,2);
});
test('fails closed on offline checks and stale job/profile contexts',async()=>{
 let context='a',resolve,replayed=0;const messages=[];const gate=create({check:()=>new Promise(r=>resolve=r),fingerprint:()=>context,blocked:m=>messages.push(m)});
 gate.intercept(event(),{action:{},kind:'click',replay:()=>replayed++});context='b';resolve({success:true,can_apply:true});await tick();assert.equal(replayed,0);assert.match(messages[0],/changed/);
 const offline=create({check:async()=>{throw Error('offline');},fingerprint:()=> 'a',blocked:m=>messages.push(m)});await offline.run(()=>replayed++);assert.equal(replayed,0);
});
test('a previous authorization cannot approve a different button or a later submission',async()=>{
 let time=0,calls=0;const action={},form={};const gate=create({check:async()=>{calls++;return {success:true,can_apply:true};},fingerprint:()=> 'a',blocked:assert.fail,now:()=>time});
 gate.intercept(event(),{action,form,kind:'click',replay:()=>{}});await tick();time=2000;
 assert.equal(gate.intercept(event(),{action,form,kind:'click',replay:()=>{}}),false);await tick();assert.equal(calls,2);
});
