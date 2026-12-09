/* Deterministic answers from explicit, application-bound facts. */
(function(root){
  'use strict';
  const clean=value=>String(value||'').toLowerCase().replace(/[^a-z0-9]/g,'');
  const year=value=>/^(?:19|20)\d{2}/.exec(String(value||''))?.[0];
  function answer(question,resume,defaults){
    const q=question.question||'',facts=resume?.facts||resume||{};
    let value,reason;
    if(question.section==='education'){
      let rows=facts.education?.length?facts.education:resume?.profileFacts?.education||[];
      if(question.entry?.school)rows=rows.filter(row=>clean(row.school||row.institution)===clean(question.entry.school));
      else if(Number.isInteger(question.entryIndex))rows=rows[question.entryIndex]?[rows[question.entryIndex]]:[];
      if(rows.length===1){
        const row=rows[0];
        if(/\bstart\b.*\byear\b/i.test(q))value=year(row.startDate||row.startYear);
        if(/\b(?:end|graduation|graduated)\b.*\byear\b|\byear\b.*\bgraduat/i.test(q))value=year(row.endDate||row.endYear||row.graduationYear||row.graduationDate);
        if(!value&&/year/i.test(q))reason='The matched education record does not supply this year. Add the actual date in ApplyFlow; it cannot be derived from graduation alone.';
      }else reason='Choose the matching education record in ApplyFlow; this field has no unambiguous education entry.';
    }
    if(!value&&/\byears?\b/i.test(q)&&!question.section){
      const matches=Object.entries(facts.skillYears||{}).filter(([name])=>new RegExp('(?:^|[^a-z0-9])'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?:$|[^a-z0-9])','i').test(q));
      if(matches.length===1&&Number.isFinite(matches[0][1]?.value)&&!matches[0][1].minimum)value=String(matches[0][1].value);
    }
    if(/\b(?:desired|expected|expectations?|target)\b/i.test(q)&&/\b(?:base|salary)\b/i.test(q)&&!/\btotal|bonus|equity/i.test(q)&&
      ['extension_defaults','user_confirmed'].includes(defaults?.source)&&/^Salary preference: Use the midpoint of the posted annual base salary range:/m.test(defaults.text||'')){
      const job=resume?.job||{},range=job.baseSalaryRange||job.salaryRange||job.compensation?.baseSalary;
      const min=Number(range?.min??range?.minimum),max=Number(range?.max??range?.maximum),currency=String(range?.currency||'').toUpperCase(),period=range?.period||range?.unit;
      if(range&&/^(?:annual|annually|year|yearly|per year)$/i.test(period||'')&&min>0&&max>=min&&currency&&(!/\bUSD\b|\$/i.test(q)||currency==='USD'))value=String(Math.round((min+max)/2));
    }
    if(value!==undefined){
      if(question.options){
        const exact=question.options.find(option=>option===value);
        if(!exact)return null;value=question.type==='checkbox'?[exact]:exact;
      }
      return {id:question.id,status:'ANSWERED',answer:value};
    }
    return reason?{id:question.id,status:'NEEDS_INPUT',answer:'',reason}:null;
  }
  const api={answer};root.SQCQAContextAnswers=api;if(typeof module!=='undefined')module.exports=api;
})(globalThis);
