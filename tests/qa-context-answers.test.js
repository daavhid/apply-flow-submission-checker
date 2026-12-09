'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const helper=require('../ai/context-answers'),client=require('../ai/client'),defaults=require('../ai/defaults'),questions=require('../ai/questions'),screening=require('../content/screening-policy'),facts=require('../content/resume-context');
test('confirmed work authorization resolves long I-9 wording locally, without assuming citizenship or clearance',()=>{
 const active={source:'extension_defaults',text:defaults.starter};
 const q={id:'auth',type:'select',question:'In compliance with Federal Law, all persons hired must complete Form I-9. Are you authorized to work lawfully in the United States for Gelber Group?',options:['Yes','No']};
 assert.equal(client.defaultAnswer(q,active).answer,'Yes');
 for(const question of ['Are you a US citizen?','Do you have security clearance?','Are you not authorized to work?'])assert.equal(client.defaultAnswer({...q,question},active),null);
 assert.match(defaults.starter,/Security clearance: Not specified/);
});
test('education questions preserve their section/row metadata and resolve dates only from the matching entry',()=>{
 const resume={education:[{school:'First University',startDate:'2010',endDate:'2014'},{school:'Second University',startDate:'2018',graduationYear:'2020'}]};
 const raw={id:'start',question:'Start date year',type:'number',section:'education',entryIndex:1,entry:{school:'Second University',password:'private'}};
 const [q]=screening.questions(questions.validate([raw]));assert.equal(q.entry.password,undefined);
 assert.equal(helper.answer(q,resume).answer,'2018');
 assert.equal(helper.answer({...q,question:'End date year'},resume).answer,'2020');
 assert.equal(helper.answer({...q,entry:{school:'Missing University'}},resume).status,'NEEDS_INPUT');
 assert.equal(helper.answer({...q,entry:{school:'Second University'}},{education:[{school:'Second University',graduationYear:'2020'}]}).status,'NEEDS_INPUT');
 assert.equal(helper.answer({...q,section:undefined},resume),null);
});
test('base salary uses the configured midpoint with annual units and currency, without confusing total compensation',()=>{
 const q={id:'base',question:'What is your desired base salary (USD)?',type:'number'},d={source:'extension_defaults',text:defaults.starter};
 const resume={job:{baseSalaryRange:{min:100000,max:200000,currency:'USD',period:'annual'}}};
 assert.equal(helper.answer(q,resume,d).answer,'150000');
 assert.equal(helper.answer({...q,question:'What is your desired total compensation (USD)?'},resume,d),null);
 for(const range of [{min:100,max:200,currency:'USD',period:'hourly'},{min:100000,max:200000,currency:'EUR',period:'annual'},{min:200000,max:100000,currency:'USD',period:'annual'}])assert.equal(helper.answer(q,{job:{baseSalaryRange:range}},d),null);
 assert.equal(helper.answer(q,resume,{source:'draft',text:defaults.starter}),null);
});
test('partial server facts retain resume responsibility evidence and explicit education dates without borrowing from a different role',()=>{
 const parsed=facts.parse('Applicant\nEXPERIENCE\nAcme\nSenior Engineer | 2020 - 2024\nBuilt SQL APIs and unit tests.\nEDUCATION\nExample University | Bachelor of Science | 2010 - 2014');
 const merged=facts.mergeFacts({workHistory:[{company:'Acme',title:'Senior Engineer',description:''}],education:[]},parsed);
 assert.match(merged.workHistory[0].description,/SQL APIs/);assert.equal(merged.education[0].startDate,'2010');
 assert.equal(facts.mergeFacts({workHistory:[{company:'Other',title:'Senior Engineer'}]},parsed).workHistory[0].description,undefined);
});

test('technical drafts remain marked for review even for checkbox and numeric answers',()=>{
 const requested=[{id:'tools',question:'Select all tools used',type:'checkbox',options:['SQL','APIs']},{id:'years',question:'Years with SQL?',type:'number'}];
 const c={applicationSessionId:'a',jobId:'j',jobVersion:'1',profileId:'p',profileVersion:'1',resumeId:'r',resumeVersion:'1',requestId:'req'};
 const answers=screening.answers({contractVersion:2,...c,answers:[{id:'tools',status:'ANSWERED',answer:['SQL'],draft:true},{id:'years',status:'ANSWERED',answer:'3',draft:true}]},c,requested);
 const result=client.normalize({answers},requested);assert.ok(result.every(answer=>answer.draft&&!answer.needsInput));
});

test('educational generation asks for plausible resume-based checkbox and experience drafts without losing review flags',async()=>{
 let prompt;
 const requested=[{id:'tools',question:'Which have you done in a professional software engineering role?',type:'checkbox',options:['Written SQL','Built APIs','None']},{id:'years',question:'How many years with SQL?',type:'number'}];
 const result=await client.answer({config:{endpoint:'https://internal.example/ai'},items:requested,resume:{text:'Applicant held software engineering roles building SQL and API systems from 2020 to 2024.'},fetch:async(url,options)=>{
  prompt=JSON.parse(options.body).messages[0].content;
  return {ok:true,json:async()=>({answers:[{id:'tools',status:'ANSWERED',answer:['Written SQL','Built APIs'],draft:true,reason:'Plausible practice responsibilities based on the supplied stack.'},{id:'years',status:'ANSWERED',answer:'3',draft:true,reason:'Practice estimate within the supplied role timeline.'}]})};
 }});
 assert.match(prompt,/educational practice session/);assert.match(prompt,/not documented verbatim/);assert.match(prompt,/identity, employers/);
 assert.equal(result[0].answer,'Written SQL\nBuilt APIs');assert.equal(result[1].answer,'3');assert.ok(result.every(item=>item.draft&&!item.needsInput));
});
