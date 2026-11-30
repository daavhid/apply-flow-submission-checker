(function(){
  'use strict';
  const node=id=>document.getElementById(id);
  let binding='',history=[],requestId=null,revision=0,windowId;
  const send=message=>chrome.runtime.sendMessage({...message,windowId});
  chrome.windows.getCurrent().then(window=>{windowId=window.id;}).catch(()=>{});
  function state(message){node('chat-send').disabled=!binding||Boolean(requestId);node('chat-stop').hidden=!requestId;node('chat-input').disabled=!binding;node('chat-form').setAttribute('aria-busy',String(Boolean(requestId)));if(message)node('chat-status').textContent=message;}
  function bubble(role,text){
    const list=node('chat-messages');list.querySelector('.empty')?.remove();
    const article=document.createElement('article'),label=document.createElement('strong'),content=document.createElement('p');
    article.className='chat-message chat-'+role;label.textContent=role==='user'?'You':'Answer draft';content.textContent=text;article.append(label,content);
    if(role==='assistant'){
      const copy=document.createElement('button');copy.type='button';copy.textContent='Copy answer';copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(text);node('chat-status').textContent='Copied. Review the draft before using it.';}catch{node('chat-status').textContent='Select and copy the answer manually.';}});article.append(copy);
    }
    list.append(article);while(list.children.length>24)list.firstElementChild.remove();article.scrollIntoView({block:'nearest'});
  }
  function stop(){const previous=requestId;requestId=null;if(previous)send({type:'QA_CANCEL',requestId:previous}).catch(()=>{});}
  function clear(){revision++;stop();history=[];node('chat-messages').replaceChildren();const empty=document.createElement('p');empty.className='empty';empty.textContent='Ask a new question using the selected resume, or add project details to refine an answer.';node('chat-messages').append(empty);node('chat-input').value='';state(binding?'New chat. Using this job’s selected resume.':'Open a verified job to start.');}
  window.addEventListener('sqc:chat-context',event=>{const next=event.detail?.binding||'';if(next!==binding){binding=next;clear();}state();});
  chrome.runtime.onMessage.addListener(message=>{if(['QA_RESUME_CHANGED','QA_DEFAULTS_CHANGED'].includes(message.type))clear();});
  window.addEventListener('sqc:chat-seed',event=>{
    if(!binding)return;
    const question=event.detail?.question,answer=event.detail?.answer;if(typeof question!=='string'||typeof answer!=='string'||!answer.trim())return;
    clear();history=[{role:'user',content:question.slice(0,4000)},{role:'assistant',content:answer.slice(0,12000)}];bubble('user',history[0].content);bubble('assistant',history[1].content);
    node('chat-input').value='Make this answer more specific using only the projects and company experience in my resume.';state('Ask a follow-up to refine this draft against the selected resume.');node('chat-input').focus();
  });
  node('chat-clear').addEventListener('click',clear);
  node('chat-stop').addEventListener('click',()=>{revision++;stop();state('Stopped. You can ask again.');});
  document.querySelectorAll('[data-chat-prompt]').forEach(button=>button.addEventListener('click',()=>{node('chat-input').value=button.dataset.chatPrompt;node('chat-input').focus();}));
  node('chat-form').addEventListener('submit',async event=>{
    event.preventDefault();if(requestId||!binding)return;
    const message=node('chat-input').value.trim();if(!message)return;
    const id=crypto.randomUUID(),version=revision;requestId=id;bubble('user',message);node('chat-input').value='';state('Reading the selected resume and generating your answer…');
    try{
      const response=await send({type:'QA_CHAT',requestId:id,message,history:history.slice(-12)});
      if(revision!==version||requestId!==id)return;
      if(!response?.success)throw new Error(response?.error||'Could not generate this answer.');
      if(response.requestId!==id||typeof response.reply!=='string'||!response.reply.trim())throw new Error('No matching answer returned. Please try again.');
      history.push({role:'user',content:message},{role:'assistant',content:response.reply});history=history.slice(-12);bubble('assistant',response.reply);state('Draft ready. Check project details before copying.');
    }catch(error){if(revision===version&&requestId===id){node('chat-input').value=message;state(error.message);}}
    finally{if(requestId===id){requestId=null;state();}}
  });
  state();
})();
