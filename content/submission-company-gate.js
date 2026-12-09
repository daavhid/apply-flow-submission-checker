/* A fresh server decision is required before final ATS submission, in either mode. */
(function(root){
 'use strict';
 function create({check,fingerprint,blocked,timeoutMs=15000,now=()=>Date.now()}){
  let pending=false,permit=null;
  async function verify(){
   const start=fingerprint();let timer;
   try{
    const result=await Promise.race([check(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('ApplyFlow could not verify company eligibility. Retry before submitting.')),timeoutMs);})]);
    if(start!==fingerprint())throw new Error('The application changed. Verify the current job before submitting.');
    if(result?.success!==true||result.can_apply!==true)throw new Error(result?.message||result?.error||'This candidate cannot apply to this company right now.');
    return true;
   }finally{clearTimeout(timer);}
  }
  function intercept(event,{action,form,kind,replay}){
   if(permit&&permit.expires>now()&&permit.fingerprint===fingerprint()){
    if(kind==='click'&&permit.action===action){permit.action=null;return true;}
    if(kind==='submit'&&permit.form===form){permit=null;return true;}
   }
   event.preventDefault();event.stopImmediatePropagation();
   if(pending)return false;
   pending=true;
   void verify().then(()=>{
    permit={action:kind==='click'?action:null,form,expires:now()+1500,fingerprint:fingerprint()};
    pending=false;replay();
   }).catch(error=>{permit=null;pending=false;blocked(error.message);});
   return false;
  }
  async function run(action){
   if(pending)return;
   pending=true;
   try{await verify();await action();}catch(error){blocked(error.message);}finally{pending=false;}
  }
  return {intercept,run};
 }
 const api={create};root.SQCCompanySubmissionGate=api;if(typeof module!=='undefined')module.exports=api;
})(typeof globalThis!=='undefined'?globalThis:this);
