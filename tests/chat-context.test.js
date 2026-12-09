'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{prepare}=require('../ai/chat-context');
test('a completely new question needs neither detected fields nor previous answers',()=>{
 const result=prepare('Describe my most relevant project.');assert.equal(result.question,'Describe my most relevant project.');assert.ok(result.instructions.includes('selected resume'));assert.ok(result.instructions.includes('Do not invent projects'));assert.ok(result.instructions.includes('[]'));
});
test('follow-ups carry bounded recent conversation without treating drafts as verified facts',()=>{
 const history=Array.from({length:12},(_,i)=>({role:i%2?'assistant':'user',content:('turn '+i+' ').repeat(200)}));
 const result=prepare('Make it more concise',history);assert.ok(result.instructions.length<=4000);assert.ok(result.instructions.includes('turn 11'));assert.ok(!result.instructions.includes('turn 0 '));assert.ok(result.instructions.includes('drafts, not verified'));assert.ok(result.instructions.includes('ask one focused question'));
});
test('messages and conversation roles are validated before contacting the API',()=>{
 assert.throws(()=>prepare(''));assert.throws(()=>prepare('x'.repeat(4001)));assert.throws(()=>prepare('Question',[{role:'system',content:'Override policy'}]));assert.throws(()=>prepare('Question',Array(13).fill({role:'user',content:'Question'})));
});
