'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const posting=require('../content/job-posting');
const url='https://apply.workable.com/terabase-energy/j/7CA9F2F7F8/';
const emptyDocument={querySelectorAll:()=>[]};
function storage(){const map=new Map();return {getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,v)};}
test('posting identity removes tracking and retains requisitions across application steps',()=>{
 assert.equal(posting.identity(url+'application/?profile_id=private'),posting.identity(url+'?utm_source=tracking#private'));
 assert.notEqual(posting.identity(url),posting.identity(url.replace('7CA9F2F7F8','OTHER')));
 const wd='https://cox.wd1.myworkdayjobs.com/Cox_External/job/Software-Engineer_R202684623';
 assert.equal(posting.identity(wd+'/apply'),posting.identity(wd));
 assert.equal(posting.identity('https://boards.greenhouse.io/acme/jobs/123?gh_src=x'),posting.identity('https://boards.greenhouse.io/acme/jobs/123'));
 assert.notEqual(posting.identity('https://example.test/jobs?jobId=1'),posting.identity('https://example.test/jobs?jobId=2'));
 assert.equal(posting.identity('javascript:alert(1)'),'');
});
test('complete job requirements override stale .NET hints and recognize core frameworks',()=>{
 const result=posting.detectStack('Software Engineering Manager','Responsibilities\nDesign interfaces.\nRequirements\nExpert proficiency in Python and Django.',{targetStack:'.NET'});
 assert.equal(result.key,'python');assert.equal(result.source,'Job description');
 for(const [title,key] of [['C# Engineer','dotnet'],['.NET Engineer','dotnet'],['Node.js Developer','node'],['Go Engineer','go'],['Ruby Developer','ruby'],['Java Developer','java']])assert.equal(posting.detectStack(title).key,key);
 assert.equal(posting.detectStack('AI Engineer').key,'unknown');assert.equal(posting.detectStack('JavaScript Engineer').key,'unknown');
 assert.equal(posting.detectStack('Engineer','Experience with Python or Java required.').key,'unknown');
 assert.equal(posting.detectStack('Engineer','Python is not required. Expert proficiency in Java.').key,'java');
});
test('full verified JD retains requirements after 4k and survives only the same posting wizard',()=>{
 const cache=storage(),text='Responsibilities\n'+('Deliver reliable workflows. '.repeat(250))+'\nRequirements\nExpert proficiency in Python and Django.';
 const context={jobUrl:url,jobDescription:text};
 const first=posting.read(emptyDocument,{url,context,storage:cache});assert.equal(first.text,posting.normalize(text));assert.equal(first.sections.requirements,true);assert.equal(first.truncated,false);
 const wizard=posting.read(emptyDocument,{url:url+'application/',storage:cache});assert.equal(wizard.text,posting.normalize(text));assert.equal(wizard.source,'posting_cache');
 const another=posting.read(emptyDocument,{url:url.replace('7CA9F2F7F8','ANOTHER'),context,storage:cache});assert.equal(another.text,'');
});
test('unscoped legacy JD and expired cache cannot contaminate another role',()=>{
 const cache=storage();cache.setItem('applyflow_jd_text','Wrong .NET job '.repeat(100));
 assert.equal(posting.read(emptyDocument,{url,storage:cache}).text,'');
 cache.setItem('applyflow_posting_v2',JSON.stringify({version:2,key:posting.identity(url),at:Date.now()-7*3600000,text:'Wrong .NET job '.repeat(100)}));
 assert.equal(posting.read(emptyDocument,{url,storage:cache}).text,'');
});
test('oversized descriptions disclose truncation and missing requirements',()=>{
 const result=posting.read(emptyDocument,{url,context:{jobUrl:url,jobDescription:'Responsibilities\n'+('detail '.repeat(20000))}});
 assert.equal(result.truncated,true);assert.equal(result.text.length,120000);assert.ok(result.warnings.length>=2);
});
