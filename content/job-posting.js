/* Complete posting text with posting-scoped wizard recovery. Never read candidate fields. */
(function(root) {
  'use strict';
  const LIMIT = 120000, CACHE = 'applyflow_posting_v2';
  const hydrated = new Map(), pending = new Map(), attempted = new Map();
  const normalize = value => String(value || '').replace(/\u00a0/g,' ').replace(/[ \t]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim();
  function identity(raw) {
    try {
      const u = new URL(raw); if (!/^https?:$/.test(u.protocol)) return '';
      const p = u.pathname.replace(/\/+$/,'');
      let match;
      if (u.hostname === 'apply.workable.com' && (match = p.match(/^\/([^/]+)\/j\/([a-z0-9]+)/i))) return `${u.origin}/${match[1].toLowerCase()}/j/${match[2].toUpperCase()}`;
      if (/\.myworkdayjobs\.com$/.test(u.hostname) && (match=p.match(/\/job\/(.+?_[a-z0-9-]+)(?:\/apply)?$/i))) return `${u.origin}/job/${match[1]}`;
      if (/smartrecruiters\.com$/.test(u.hostname) && (match=p.match(/^\/([^/]+)\/(\d+)/))) return `${u.origin}/${match[1]}/${match[2]}`;
      if (/\.csod\.com$/.test(u.hostname) && (match=p.match(/\/requisition\/(\d+)/))) return `${u.origin}/requisition/${match[1]}`;
      if (/boards\.(?:eu\.)?greenhouse\.io$|job-boards\.(?:eu\.)?greenhouse\.io$/.test(u.hostname) && (match=p.match(/^\/([^/]+)\/jobs\/(\d+)/))) return `${u.origin}/${match[1]}/jobs/${match[2]}`;
      if (/jobs\.lever\.co$|jobs\.ashbyhq\.com$/.test(u.hostname) && (match=p.match(/^\/([^/]+)\/([^/]+)/))) return `${u.origin}/${match[1]}/${match[2]}`;
      const jobQuery = ['gh_jid','jobId','jobid','requisitionId','reqId','job','id'].flatMap(k=>u.searchParams.has(k)?[[k,u.searchParams.get(k)]]:[]);
      return u.origin+p.replace(/\/(?:apply|application)(?:\/.*)?$/i,'')+(jobQuery.length?'?'+new URLSearchParams(jobQuery).toString():'');
    } catch (_) { return ''; }
  }
  function sections(text) {
    return { responsibilities: /responsibilit|what you(?:'|’)ll do|about the role|duties/i.test(text), requirements: /requirements|qualifications|what (?:we(?:'|’)re|you) (?:looking|bring|need)|expert proficiency|must.have/i.test(text), benefits: /benefits|what we offer|compensation/i.test(text) };
  }
  function contentText(node) {
    const clone = node.cloneNode(true);
    clone.querySelectorAll('script,style,noscript,nav,footer,form,button,input,textarea,select,[role="navigation"],[hidden],[aria-hidden="true"],#sqc-hud-container,#sqc-modal-overlay,[data-ui*="related"],[class*="related-jobs"],[class*="cookie-banner"]').forEach(n=>n.remove());
    // Detached innerText is unreliable and textContent collapses adjacent list items. Insert explicit blocks.
    clone.querySelectorAll('br').forEach(n=>n.replaceWith('\n'));
    clone.querySelectorAll('p,li,h1,h2,h3,h4,section,div').forEach(n=>n.append('\n'));
    return normalize(clone.textContent);
  }
  function htmlText(doc, value) { const inert=doc.implementation.createHTMLDocument('');inert.body.innerHTML=String(value||'');return contentText(inert.body); }
  function objects(value, found=[], depth=0) {
    if (!value || depth>12 || typeof value!=='object' || found.length>100) return found;
    if (Array.isArray(value)) { value.forEach(v=>objects(v,found,depth+1));return found; }
    if ([].concat(value['@type']||[]).includes('JobPosting')) found.push(value);
    for (const [k,v] of Object.entries(value)) if (k!=='description') objects(v,found,depth+1);
    return found;
  }
  function read(doc, options={}) {
    const url=options.url || root.location?.href || '', key=identity(url), storage=options.storage;
    const candidates=[];
    const add=(text,source,meta={})=>{text=normalize(text);if(text.length>150)candidates.push({text,source,...meta});};
    const native=hydrated.get(key);
    if(native && Date.now()-native.at<10*60*1000)add(native.text,'public_ats_api',{title:native.title,company:native.company});
    const postings=[];
    for(const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try { if(script.textContent.length<2000000)objects(JSON.parse(script.textContent),postings); } catch(_) {}
    }
    const matching=postings.filter(p=>p.url&&identity(p.url)===key);
    for(const p of matching.length?matching:postings.length===1&&!postings[0].url?postings:[]) {
      // Some ATS split requirements from description even in their JobPosting object.
      add([p.description,p.responsibilities,p.requirements,p.qualifications,p.skills,p.experienceRequirements,p.benefits].filter(v=>typeof v==='string'||Array.isArray(v)).map(v=>htmlText(doc,Array.isArray(v)?v.join('\n'):v)).join('\n\n'),'structured_job_posting',{title:normalize(p.title),company:normalize(p.hiringOrganization?.name)});
    }
    const selectors = '[data-automation-id="jobPostingDescription"], [data-ui="job-description"], [data-ui="job-requirements"], [data-ui="job-benefits"], [data-ui="job-overview"], [data-ui="job-details"], [data-testid="job-description"], [data-qa="job-description"], [itemprop="description"], .job-description, #job-description, .posting-description, .section-description, .section-qualifications, [class*="jobDescription"], [id*="jobDescription"], [class*="job-description"], [id*="job-description"], [class*="job-requirements"], [class*="job-benefits"], [data-qa="job-description-section"]';
    const nodes=Array.from(doc.querySelectorAll(selectors)).filter(n=>!n.closest('form,nav,footer,[hidden],[aria-hidden="true"],[data-ui*="related"],[class*="related-jobs"],[class*="recommended-jobs"]'));
    const roots=nodes.filter(n=>!nodes.some(other=>other!==n&&other.contains(n)));
    const descriptions=roots.filter(n=>n.matches('[data-ui="job-description"], [data-automation-id="jobPostingDescription"], .job-description, #job-description, .posting-description, [itemprop="description"]'));
    const ambiguous=new Set(descriptions.map(contentText)).size>1;
    const unique=[];
    for(const n of roots) { const text=contentText(n);if(text&&!unique.some(t=>t.includes(text)))unique.push(text); }
    if(!ambiguous)add(unique.join('\n\n'),'posting_sections');
    // A semantic article often includes description AND requirements, while .job-description contains only the first.
    for(const n of doc.querySelectorAll('main, article, [role="main"], #content')) {
      if(ambiguous)break; // A job-list page is not a single posting.
      if(n.closest('form'))continue;
      const text=contentText(n);
      if(sections(text).requirements && sections(text).responsibilities) add(text,'posting_body');
    }
    let cached;
    try {cached=JSON.parse(storage?.getItem(CACHE)||'null');} catch(_) {}
    const context=options.context;
    if(context?.jobUrl && identity(context.jobUrl)===key) add(context.jobDescription,'verified_applyflow',{title:context.jobTitle,company:context.company});
    const rank = c => (sections(c.text).requirements?300:0)+(sections(c.text).responsibilities?200:0)+(sections(c.text).benefits?10:0)+(c.source==='public_ats_api'?80:0)+(c.source==='structured_job_posting'?40:0)+(c.source==='posting_sections'?30:0)+(c.source==='verified_applyflow'?-50:0)+Math.min(c.text.length,80000)/1000;
    candidates.sort((a,b)=>rank(b)-rank(a));
    let selected=candidates[0];
    if(cached?.key===key && cached.version===2 && Date.now()-cached.at<6*60*60*1000 && cached.text?.length>150) {
      const prior={...cached,source:'posting_cache'};
      if(!selected || (rank(prior)>rank(selected) && !['structured_job_posting','posting_sections','posting_body'].includes(selected.source))) selected=prior;
    }
    if(!selected) return {text:'',key,source:'unavailable',sections:sections(''),warnings:['The complete posting is not available on this page. Open the job details first.']};
    const originalLength=selected.text.length, truncated=originalLength>LIMIT;
    const result={...selected,key,text:selected.text.slice(0,LIMIT),truncated,originalLength,sections:sections(selected.text),warnings:[]};
    if(!result.sections.requirements)result.warnings.push('Requirements section was not found; verify the full posting before tailoring.');
    if(truncated)result.warnings.push('Posting exceeds the extraction limit; review the original for omitted content.');
    try {if(key)storage?.setItem(CACHE,JSON.stringify({...result,version:2,at:Date.now()}));} catch(_) {}
    return result;
  }
  /** Public first-party Workable sections also cover direct-to-application links. No cookies or candidate data. */
  async function refresh(doc, options={}) {
    const url=options.url||root.location?.href||'',key=identity(url);
    if(!/^https:\/\/apply\.workable\.com\//.test(key))return false;
    const match=new URL(key).pathname.match(/^\/([a-z0-9_-]+)\/j\/([a-z0-9]+)$/i);
    const request=options.fetch||root.fetch?.bind(root);
    if(!match||!request)return false;
    if(hydrated.has(key)&&Date.now()-hydrated.get(key).at<10*60*1000)return false;
    if(pending.has(key))return pending.get(key);
    if(Date.now()-(attempted.get(key)||0)<60000)return false;
    attempted.set(key,Date.now());
    const task=(async()=>{
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
      try {
        const endpoint=`https://apply.workable.com/api/v2/accounts/${encodeURIComponent(match[1])}/jobs/${encodeURIComponent(match[2])}`;
        const response=await request(endpoint,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',signal:controller.signal,headers:{Accept:'application/json'}});
        if(!response.ok||!/application\/json/i.test(response.headers.get('content-type')||''))return false;
        const reader=response.body?.getReader();let raw='';
        if(reader){const decoder=new TextDecoder();let size=0;try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2000000){await reader.cancel();return false;}raw+=decoder.decode(value,{stream:true});}raw+=decoder.decode();}finally{reader.releaseLock();}}
        else {raw=await response.text();if(raw.length>2000000)return false;}
        const data=JSON.parse(raw);
        if(data.shortcode?.toUpperCase()!==match[2].toUpperCase()||typeof data.title!=='string'||typeof data.description!=='string'||typeof data.requirements!=='string')return false;
        const text=[['Description and responsibilities',data.description],['Requirements',data.requirements],['Benefits',data.benefits]].filter(([,v])=>typeof v==='string'&&v.trim()).map(([label,v])=>label+'\n'+htmlText(doc,v)).join('\n\n');
        hydrated.set(key,{text,title:data.title,company:match[1].replace(/-/g,' '),at:Date.now()});
        return true;
      }catch(_){return false;}finally{clearTimeout(timer);pending.delete(key);}
    })();
    pending.set(key,task);return task;
  }
  function detectStack(title='',text='',context={}) {
    const families=[
      ['python','Python',/\b(?:python|django|fastapi|flask)\b/i],
      ['dotnet','C# / .NET',/(?:\bc#(?=$|[^a-z0-9])|(?:^|[^a-z0-9])\.net\b|\b(?:asp\.net|dotnet|csharp|blazor|entity framework)\b)/i],
      ['java','Java',/\b(?:java|spring boot|spring framework|jvm)\b/i],
      ['php','PHP',/\b(?:php|laravel|symfony)\b/i],
      ['node','Node.js / TypeScript',/\b(?:node\.?js|nestjs|express\.js)\b/i],
      ['go','Go',/\b(?:golang|go language|go programming|go developer|go engineer)\b/i],
      ['ruby','Ruby',/\b(?:ruby|rails)\b/i]
    ];
    const lines=text.split(/\n|(?<=[.!?])\s+/).filter(l=>!/\b(?:not required|not necessary|not used)\b|\bno\b.{0,30}\bexperience\b.{0,20}\brequired\b/i.test(l));
    const ranked=families.map(([key,label,re])=>({key,title:label,score:(re.test(title)?20:0)+lines.reduce((s,l)=>s+(re.test(l)?(/\b(?:expert|proficien|must|requir|primary|strong experience)/i.test(l)?4:1):0),0)})).sort((a,b)=>b.score-a.score);
    if(ranked[0].score>0&&(ranked[1].score===0||ranked[0].score>=2*ranked[1].score))return {...ranked[0],source:'Job description',confidence:'high'};
    if(ranked[0].score>0)return {key:'unknown',title:'Multiple supported stacks',confidence:'low',source:'Job description'};
    // Verified assignment hints are fallback evidence, not authority over a complete live posting.
    const hint=context.targetStack||context.techStack||context.stack||'';
    const family=families.find(([, , re])=>re.test(hint));
    return family?{key:family[0],title:family[1],confidence:'explicit',source:'Apply-Flow'}:{key:'unknown',title:'General Engineering',confidence:'low'};
  }
  const api={read,refresh,identity,sections,normalize,contentText,detectStack};
  root.SQCJobPosting=api;
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
})(typeof window!=='undefined'?window:globalThis);
