/**
 * Master Content Script - Live Form Tracker & Capture-Phase Submit Interceptor
 */

window.SubmissionCheckerCore = (function () {
  'use strict';
  window.__SQC_CONTEXT_SETTINGS = { integrationMode: 'applyflow' };

  let activeProfile = null;
  let currentSettings = null;
  let allProfiles = [];
  let currentValidation = { isValid: true, errors: [], warnings: [], fieldErrorMap: new Map() };
  let currentExtractedData = null;
  let currentDuplicateRecord = null;
  let lastIframeExtractedData = null;
  let isSubmittingProgrammatically = false;
  let debounceTimer = null;
  let sessionScreenshots = [];
  let screenshotDebounceTimer = null;
  let liveSnapshotTimer,lastLiveSignature='',lastLiveSentAt=0,liveSyncState=null;
  let lastCapturedSignature = '';
  const capturedFormStates=new Set();
  let isCapturingScreenshot = false;
  window.addEventListener('sqc:posting-ready', () => {
    if (hasVerifiedContext()) runExtractionAndValidation();
  });

  function hasVerifiedContext() {
    return window.SQCContextPolicy?.ready(currentSettings, window.location.href) === true;
  }

  function requireVerifiedContext() {
    if (hasVerifiedContext()) return true;
    SubmissionHUD.showToast(currentSettings?.integrationMessage || 'Verify this assignment in ApplyFlow before continuing.');
    return false;
  }

  function contextStamp() {
    const c = currentSettings?.verifiedContext;
    return { application_session_id: c?.applicationSessionId, profile_version: c?.profileVersion,
      profile_assignment_id: c?.profileAssignmentId, profile_assignment_version: c?.profileAssignmentVersion,
      job_version: c?.jobVersion, resume_id: c?.resumeId, resume_version: c?.resumeVersion };
  }

  function observePortalNavigation(event) {
    if(window!==window.top||event.origin!=='https://jobs.ashbyhq.com'||typeof event.data!=='string')return;
    const kind=event.data==='reset_jid'?'ATS_RESET_JOB_SELECTION':/^set_jid=.{1,200}$/.test(event.data)?'ATS_SET_JOB_SELECTION':null;
    if(!kind)return;
    const source=Array.from(document.querySelectorAll('iframe')).some(frame=>{
      try{return frame.contentWindow===event.source&&new URL(frame.src).origin===event.origin;}catch(_){return false;}
    });
    if(!source)return;
    try{Promise.resolve(chrome.runtime.sendMessage({type:'SQC_RECORD_PORTAL_NAVIGATION',kind,frameOrigin:event.origin})).catch(()=>{});}catch(_){}
  }

  // Global initialization guard to prevent duplicate executions in the same frame
  if (window.__SQC_INITIALIZED) {
    return window.SubmissionCheckerCore || {};
  }
  window.__SQC_INITIALIZED = true;

  let isCoreActive = false;
  let isRouteWatcherBound = false;
  let handleRouteTransition = null, observedRoute = window.location.href, configSequence = 0;
  let initializing = false, discoveryObserver = null, discoveryTimer = null;
  let availabilityCheckKey='';
  function portalBlocked(){
    if(currentSettings?.portalAvailability?.blocking)return true;
    const detector=window.SQCPortalAvailability;if(!detector)return false;
    const result=detector.classify(detector.inspect(document));
    if(result.blocking&&window===window.top&&hasVerifiedContext()){
      const key=window.location.href+'|'+result.state+'|'+result.evidence;
      if(availabilityCheckKey!==key){availabilityCheckKey=key;chrome.runtime.sendMessage({type:'SQC_CHECK_PORTAL_AVAILABILITY'}).catch(()=>{availabilityCheckKey='';});}
    }else if(!result.blocking)availabilityCheckKey='';
    return result.blocking;
  }
  async function eligiblePortal() {
    window.__SQC_PORTAL_ELIGIBLE_URL = null;
    if (window.JobFormExtractor?.isJobApplicationPortal()) return true;
    try {
      const url = window.location.href;
      const result = await chrome.runtime.sendMessage({type: 'SQC_PORTAL_ELIGIBILITY'});
      if (result?.eligible && window.location.href === url) { window.__SQC_PORTAL_ELIGIBLE_URL = url; return true; }
    } catch (_) {}
    return false;
  }
  function deactivateCore() {
    isCoreActive = false;
    configSequence++;
    activeProfile = null;
    currentSettings = { integrationMode: 'applyflow', verifiedContext: null };
    window.__SQC_CONTEXT_SETTINGS = currentSettings;
    window.__SQC_ACTIVE_PROFILE = null;
    window.__SQC_PORTAL_ELIGIBLE_URL = null;
    clearInterval(window.__SQC_CONTEXT_REFRESH_TIMER);
    window.__SQC_CONTEXT_REFRESH_TIMER = null;
    if (window.JobFormExtractor) window.JobFormExtractor.cleanupNonJobSession();
    if (window.SubmissionHUD) window.SubmissionHUD.destroy();
  }
  function watchForPortal() {
    if (discoveryObserver || !document.documentElement) return;
    discoveryObserver = new MutationObserver(mutations => {
      if (isCoreActive || initializing) return;
      if (!mutations.some(m => Array.from(m.addedNodes).some(node => node.nodeType === 1 &&
        (node.matches?.('form, input, textarea, select, iframe') || node.querySelector?.('form, input, textarea, select, iframe'))))) return;
      clearTimeout(discoveryTimer); discoveryTimer = setTimeout(() => init(), 200);
    });
    discoveryObserver.observe(document.documentElement, {childList: true, subtree: true});
  }
  chrome.runtime.onMessage.addListener(message => {
    if(message.type==='SQC_ROUTE_CHANGED'){handleRouteTransition?.();return;}
    if (!isCoreActive && ['STATE_UPDATED', 'SQC_CONTEXT_AVAILABLE'].includes(message.type)) init();
    else if (isCoreActive && message.type === 'SQC_CONTEXT_AVAILABLE') fetchConfig().then(() => { tryAutoRestore(); runExtractionAndValidation(); });
  });

  function bindRouteWatcher() {
    if (isRouteWatcherBound) return;
    isRouteWatcherBound = true;

    handleRouteTransition = async () => {
      if(observedRoute===window.location.href) return;
      observedRoute=window.location.href;
      const route=observedRoute;
      const isEligible = await eligiblePortal();
      if(window.location.href!==route) return;
      if (!isEligible) {
        deactivateCore();
        return;
      }

      // If page is now an eligible job portal but checker was not active, initialize it
      if (!isCoreActive) {
        init();
        return;
      }

      if (currentSettings?.integrationMode === 'applyflow') {
        currentSettings = { ...currentSettings, verifiedContext: null };
        window.__SQC_CONTEXT_SETTINGS = currentSettings;
        activeProfile = null;
        fetchConfig().then(() => { tryAutoRestore(); runExtractionAndValidation(); });
      }
      setTimeout(() => {
        tryAutoRestore();
        runExtractionAndValidation();
      }, 200);
      setTimeout(() => {
        tryAutoRestore();
        runExtractionAndValidation();
        if (window.SubmissionHUD && window.SubmissionHUD.promptTailoredResumeIfNeeded) {
          window.SubmissionHUD.promptTailoredResumeIfNeeded();
        }
      }, 800);
    };

    window.addEventListener('popstate', handleRouteTransition);
    window.addEventListener('hashchange', handleRouteTransition);

    const origPush = history.pushState;
    history.pushState = function () {
      try { capturePreTransitionSnapshot(); } catch (_) {}
      origPush.apply(this, arguments);
      handleRouteTransition();
    };
    const origReplace = history.replaceState;
    history.replaceState = function () {
      try { capturePreTransitionSnapshot(); } catch (_) {}
      origReplace.apply(this, arguments);
      handleRouteTransition();
    };
  }

  async function init() {
    if (initializing) return;
    initializing = true;
    try {
      bindRouteWatcher();
      watchForPortal();

      // Don't inject or run on the backend dashboard command center itself
      if (window.location.hostname === 'localhost' && (window.location.pathname === '/' || window.location.pathname === '/index.html')) {
        return;
      }

      // Activate only for ApplyFlow launches or backend-approved continuations.
      const isEligible = await eligiblePortal();
      if (!isEligible) {
        deactivateCore();
        return;
      }

      isCoreActive = true;
      bindSubmitInterception();
      await fetchConfig();
      // Refresh authentication and assignment leases, including sign-out/reassignment in ApplyFlow.
      if (!window.__SQC_CONTEXT_REFRESH_TIMER) {
        window.__SQC_CONTEXT_REFRESH_TIMER = setInterval(async () => {
          if (!isCoreActive) return;
          await fetchConfig();
          runExtractionAndValidation();
        }, 30000);
      }

      // Check bound tab session right away to restore already applied state before any async calls
      try {
        const rawBound = sessionStorage.getItem('applyflow_bound_session');
        if (rawBound) {
          const bs = JSON.parse(rawBound);
          const currentCanon = window.JobFormExtractor?.getCanonicalJobPath ? window.JobFormExtractor.getCanonicalJobPath(window.location.href) : '';
          const isMatch = Boolean(
            (bs.canonicalPath && currentCanon && (bs.canonicalPath === currentCanon || currentCanon.startsWith(bs.canonicalPath) || bs.canonicalPath.startsWith(currentCanon))) ||
            (bs.jobId && window.location.href.includes(bs.jobId))
          );
          if (isMatch && bs && (bs.status === 'APPLIED' || bs.status === 'SUBMITTED' || bs.status === 'ALREADY_APPLIED')) {
            currentDuplicateRecord = {
              appliedAt: bs.appliedAt || new Date().toISOString(),
              status: bs.status,
              profile_assigned: bs.profileName || activeProfile?.fullName,
              applier_id: bs.applierId,
              message: `Candidate was already applied in Apply-Flow on ${bs.appliedAt ? new Date(bs.appliedAt).toLocaleDateString() : 'earlier date'}.`
            };
            currentValidation.isAlreadyApplied = true;
            currentValidation.errors = (currentValidation.errors || []).filter(
              e => e.rule !== 'REQUIRED_FIELD_UNANSWERED' && e.rule !== 'RESUME_MISSING'
            );
            currentValidation.isValid = currentValidation.errors.length === 0;
            SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, currentDuplicateRecord);
            if (typeof SubmissionHUD.setAlreadyApplied === 'function') {
              SubmissionHUD.setAlreadyApplied(currentDuplicateRecord);
            }
            restrictPortalInteractions(true, currentDuplicateRecord);
          } else if (!isMatch) {
            // Stale session from a previous job in this tab — clean it up!
            sessionStorage.removeItem('applyflow_bound_session');
            sessionStorage.removeItem('applyflow_job_id');
            sessionStorage.removeItem('applyflow_profile_id');
            sessionStorage.removeItem('applyflow_profile_name');
            sessionStorage.removeItem('applyflow_applier_id');
            sessionStorage.removeItem('applyflow_job_title');
            sessionStorage.removeItem('applyflow_company');
            sessionStorage.removeItem('applyflow_req_id');
            currentDuplicateRecord = null;
            currentValidation.isAlreadyApplied = false;
            restrictPortalInteractions(false);
          }
        }
      } catch (_) {}

      // Attempt automated form restoration once on initial load
      tryAutoRestore();

      // Cross-frame message handling: coordinates top window and child iframes seamlessly
      window.addEventListener('message', (event) => {
        observePortalNavigation(event);
        // Page postMessage is not an authentication channel. Each frame gets context from the worker.
        if (currentSettings?.integrationMode === 'applyflow') return;
        if (!event.data || typeof event.data !== 'object') return;

        // CHILD IFRAME: Received instructions or sync from Top Window
        if (window !== window.top) {
          if (event.data.type === 'SQC_SYNC_CONFIG') {
            if (event.data.activeProfile) {
              activeProfile = event.data.activeProfile;
              window.__SQC_ACTIVE_PROFILE = activeProfile;
            }
            if (event.data.currentSettings) currentSettings = event.data.currentSettings;
            if (event.data.allProfiles) allProfiles = event.data.allProfiles;
            if (event.data.persistedSession) window.__SQC_PERSISTED_AF_SESSION = event.data.persistedSession;
            if (event.data.applyFlowContext) {
              applyFlowContext = event.data.applyFlowContext;
              window.__SQC_APPLYFLOW_CONTEXT = applyFlowContext;
            }
            runExtractionAndValidation();
          } else if (event.data.type === 'SQC_RESTORE_FORM_TRIGGER') {
            if (event.data.profile) {
              activeProfile = event.data.profile;
              window.__SQC_ACTIVE_PROFILE = activeProfile;
            }
            if (event.data.settings) currentSettings = event.data.settings;
            try {
              const res = JobFormExtractor.restoreSavedForm(activeProfile, currentSettings);
              runExtractionAndValidation();
              try {
                window.top?.postMessage({
                  type: 'SQC_RESTORE_FORM_RESULT',
                  count: res?.count || 0
                }, '*');
              } catch (_) {}
            } catch (_) {}
          } else if (event.data.type === 'SQC_TRIGGER_EXTRACTION') {
            runExtractionAndValidation();
          }
          return;
        }

        // TOP WINDOW: Orchestrates HUD and merges data extracted inside child iframes
        if (window === window.top) {
          if (event.data.type === 'SQC_IFRAME_EXTRACTED_DATA') {
            const iframeData = event.data.data;
            if (iframeData && iframeData.total_fields_count > 0) {
              lastIframeExtractedData = iframeData;
              const currentCount = currentExtractedData?.total_fields_count || 0;
              // If iframe has more fields or current top window is an empty wrapper
              if (iframeData.total_fields_count >= currentCount || currentCount === 0) {
                currentExtractedData = iframeData;
                currentValidation = JobFormValidator.validate(currentExtractedData, activeProfile, currentSettings);
                SubmissionHUD.updateDrawer(currentExtractedData, currentValidation);
                SubmissionHUD.updateApplyFlowInfo(JobFormExtractor.extractApplyFlowParams(), applyFlowContext);
              }
            }
            // Send current activeProfile and settings back to child iframe
            try {
              event.source?.postMessage({
                type: 'SQC_SYNC_CONFIG',
                activeProfile,
                currentSettings,
                allProfiles,
                persistedSession: window.__SQC_PERSISTED_AF_SESSION,
                applyFlowContext
              }, '*');
            } catch (_) {}
          } else if (event.data.type === 'SQC_RESTORE_FORM_RESULT') {
            const count = event.data.count || 0;
            if (count > 0) {
              SubmissionHUD.showToast(`✨ Filled ${count} field${count === 1 ? '' : 's'} in application form!`);
              runExtractionAndValidation();
            }
          } else if (event.data.type === 'SQC_REQUEST_CONFIG') {
            try {
              event.source?.postMessage({
                type: 'SQC_SYNC_CONFIG',
                activeProfile,
                currentSettings,
                allProfiles,
                persistedSession: window.__SQC_PERSISTED_AF_SESSION,
                applyFlowContext
              }, '*');
            } catch (_) {}
          } else if (event.data.type === 'SQC_SHOW_TOAST') {
            SubmissionHUD.showToast(event.data.message);
          } else if (event.data.type === 'SQC_SHOW_BLOCKING_MODAL') {
            SubmissionHUD.showBlockingModal(event.data.validation, event.data.extractedData, event.data.reason);
          } else if (event.data.type === 'SQC_ATTACH_RESUME_TO_PORTAL') {
            const { filename, mimeType, base64, resumeText, profile } = event.data;
            if (window.SubmissionHUD?.attachResumeToPortal && window.SubmissionHUD?.base64ToFile) {
              const file = window.SubmissionHUD.base64ToFile(base64, filename);
              const res = window.SubmissionHUD.attachResumeToPortal(resumeText, profile || activeProfile, file);
              if (res && (res.fileInputsCount > 0 || res.triggerActivated)) {
                try {
                  window.top?.postMessage({
                    type: 'SQC_RESUME_ATTACH_SUCCESS',
                    filename,
                    count: res.fileInputsCount,
                    triggerActivated: res.triggerActivated
                  }, '*');
                } catch (_) {}
              }
            }
          } else if (event.data.type === 'SQC_RESUME_ATTACH_SUCCESS') {
            if (window === window.top) {
              SubmissionHUD.showToast(`🎉 Attached resume "${event.data.filename}" to portal form!`);
              runExtractionAndValidation();
            }
          }
        }
      });

      // If running inside a child frame, ask top window for the active candidate profile & config
      if (window !== window.top) {
        try {
          window.top.postMessage({ type: 'SQC_REQUEST_CONFIG' }, '*');
        } catch (_) {}
      }

      // Run initial field extraction and staggered passes for dynamic SPA forms (Jobvite, Workday, Paylocity, etc.)
      runExtractionAndValidation();
      setTimeout(() => { runExtractionAndValidation(); }, 400);
      setTimeout(() => {
        runExtractionAndValidation();
        if (window.SubmissionHUD && window.SubmissionHUD.promptTailoredResumeIfNeeded) {
          window.SubmissionHUD.promptTailoredResumeIfNeeded();
        }
      }, 1200);
      setTimeout(() => { runExtractionAndValidation(); }, 2500);

      // MutationObserver to catch dynamically rendered form wizard steps AND confirmation/success states
      let domObserverTimeout = null;
      const spaObserver = new MutationObserver((mutations) => {
        const hasRelevantNodes = mutations.some(m => {
          const target=m.target?.nodeType===3?m.target.parentElement:m.target;
          if (target?.closest?.('#sqc-hud-container, #sqc-modal-overlay, #sqc-job-status, .sqc-root')) return false;
          if (m.type === 'characterData' || m.type === 'attributes') return /(?:application.{0,100}(?:submitted|received|sent)|thank\s*you\s+for\s+applying|successfully\s+applied)/i.test(target?.textContent||'');
          if (m.removedNodes.length > 0) return true;
          return Array.from(m.addedNodes).some(n => 
            n.nodeType === 1 && (
              n.matches?.('input, select, textarea, form, [role="combobox"], [role="alert"], [role="status"], [class*="success"], [class*="confirm"], [class*="applied"], h1, h2, h3, p, div, section') ||
              n.querySelector?.('input, select, textarea, [role="alert"], [role="status"], [class*="success"], [class*="confirm"], [class*="applied"]')
            )
          );
        });
        if (hasRelevantNodes) {
          if (domObserverTimeout) return;
          domObserverTimeout = setTimeout(() => {
            domObserverTimeout = null;
            runExtractionAndValidation();
          }, 300);
        }
      });
      spaObserver.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'class', 'style'] });

      // Listen for all input/paste/change events across the entire page
      bindLiveFormTracking();

      // Bind capture-phase submit interception & Quick Apply watcher
      bindSubmitInterception();

      // Observe navigation snapshots without changing employer URLs or fragments.
      bindOutboundRedirectTracking();

      // Listen for state changes from popup/options or background
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg.type === "STATE_UPDATED") {
          fetchConfig().then(() => {
            hasAlertedContextMismatch = false;
            duplicateCheckedUrl = null;
            loggedAlreadyAppliedJobKey = null;
            currentExtractedData = null;
            currentValidation = { isValid: true, errors: [], warnings: [], fieldErrorMap: new Map() };
            if (window.SubmissionHUD) {
              window.SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings);
            }
            // Purge any stale session storage keys from other candidate profiles
            try {
              for (let i = sessionStorage.length - 1; i >= 0; i--) {
                const k = sessionStorage.key(i);
                if (k && k.startsWith('sqc_app_') && activeProfile && !k.startsWith(`sqc_app_${activeProfile.id}_`)) {
                  sessionStorage.removeItem(k);
                }
              }
            } catch (_) {}
            tryAutoRestore();
            runExtractionAndValidation();
          });
        } else if (msg.type === "RESTORE_FORM") {
          const res = restoreFormManually();
          sendResponse({ success: true, count: res?.count || 0 });
        }
      });
    } catch (err) {
      console.warn("[Submission Checker] Initialization notice:", err);
    } finally { initializing = false; }
  }

  let lastHighlightedCaptcha = null;
  function highlightCaptchaChallenge(captchaInfo) {
    if (lastHighlightedCaptcha && (!captchaInfo || !captchaInfo.has_captcha || lastHighlightedCaptcha !== captchaInfo.element)) {
      try {
        lastHighlightedCaptcha.classList.remove('sqc-captcha-highlight');
      } catch (_) {}
      lastHighlightedCaptcha = null;
    }

    if (currentSettings?.detectCaptchaAndAlert !== false && captchaInfo?.has_captcha && captchaInfo?.element) {
      try {
        captchaInfo.element.classList.add('sqc-captcha-highlight');
        lastHighlightedCaptcha = captchaInfo.element;
      } catch (_) {}
    }
  }

  function hasContextMismatchCheck() {
    const af = JobFormExtractor?.extractApplyFlowParams?.() || {};
    const targetName = (af.profileName || sessionStorage.getItem('applyflow_profile_name') || '').trim();
    const targetId = (af.profileId || sessionStorage.getItem('applyflow_profile_id') || '').trim();
    if (!targetName && !targetId) return false;
    if (!activeProfile) return true;

    const idMatch = Boolean(targetId && activeProfile.id && String(targetId).toLowerCase() === String(activeProfile.id).toLowerCase());
    let nameMatch = false;
    if (targetName) {
      const tLower = targetName.toLowerCase();
      const validNames = [
        activeProfile.fullName,
        activeProfile.legalName,
        activeProfile.preferredName,
        activeProfile.firstName && activeProfile.lastName ? `${activeProfile.firstName} ${activeProfile.lastName}` : null,
        ...(activeProfile.nameAliases || [])
      ].filter(Boolean).map(n => n.toLowerCase());
      nameMatch = validNames.some(vn => vn === tLower || vn.includes(tLower) || tLower.includes(vn));
    }
    return !idMatch && !nameMatch;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // ── Portal Interaction Lock Barrier for Already-Applied Jobs ──
  let portalLockClickBlocker = null;

  function restrictPortalInteractions(isLocked, record = null) {
    const existingBanner = document.getElementById('sqc-portal-lock-banner');

    if (!isLocked) {
      if (existingBanner) existingBanner.remove();
      if (portalLockClickBlocker) {
        window.removeEventListener('click', portalLockClickBlocker, true);
        window.removeEventListener('keydown', portalLockClickBlocker, true);
        portalLockClickBlocker = null;
      }
      document.querySelectorAll('[data-sqc-locked="1"]').forEach(el => {
        el.removeAttribute('data-sqc-locked');
      });
      return;
    }

    // A. Inject Sticky Lock Banner across the top of page/portal if not already present
    if (!existingBanner) {
      const banner = document.createElement('div');
      banner.id = 'sqc-portal-lock-banner';
      banner.className = 'sqc-portal-lock-banner';

      const candName = record?.profile_assigned || record?.candidate?.profile_name || activeProfile?.fullName || 'this candidate';
      const appliedDate = record?.appliedAt ? new Date(record.appliedAt).toLocaleDateString() : '';
      const byUser = record?.applier_id || record?.candidate?.assigned_applier || '';
      const bannerDesc = record?.message || `Candidate ${candName} was already submitted to this job in Apply-Flow${appliedDate ? ` on ${appliedDate}` : ''}${byUser ? ` by ${byUser}` : ''}. Portal fields are locked to prevent duplicate submissions.`;

      banner.innerHTML = `
        <div class="sqc-lock-banner-left">
          <div class="sqc-lock-banner-icon">🔒</div>
          <div class="sqc-lock-banner-body">
            <div class="sqc-lock-banner-title">Job Already Applied · Form Locked</div>
            <div class="sqc-lock-banner-desc">${escapeHtml(bannerDesc)}</div>
          </div>
        </div>
        <div class="sqc-lock-banner-actions">
          <button type="button" class="sqc-lock-unlock-btn" id="sqc-btn-portal-manual-unlock">Manual Unlock</button>
        </div>
      `;

      try {
        if (document.body) {
          document.body.prepend(banner);
        } else {
          document.documentElement.prepend(banner);
        }
      } catch (_) {}

      const unlockBtn = banner.querySelector('#sqc-btn-portal-manual-unlock');
      if (unlockBtn) {
        unlockBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          restrictPortalInteractions(false);
          SubmissionHUD.showToast('🔓 Portal fields unlocked. Proceed with caution.');
        });
      }
    }

    // B. Find portal form inputs and submit buttons to lock
    try {
      const inputs = document.querySelectorAll('input:not([type="hidden"]), textarea, select, [contenteditable="true"]');
      inputs.forEach(el => {
        if (el.closest('#sqc-hud-container, #sqc-modal-overlay, #sqc-portal-lock-banner')) return;
        el.setAttribute('data-sqc-locked', '1');
      });

      const buttons = document.querySelectorAll('button, input[type="submit"], [role="button"]');
      buttons.forEach(el => {
        if (el.closest('#sqc-hud-container, #sqc-modal-overlay, #sqc-portal-lock-banner')) return;
        const text = (el.innerText || el.value || '').toLowerCase();
        if (/apply|submit|send|finish|complete/i.test(text) || el.type === 'submit') {
          el.setAttribute('data-sqc-locked', '1');
        }
      });
    } catch (_) {}

    // C. Capture-phase blocker prevents clicks and keyboard entry into locked fields
    if (!portalLockClickBlocker) {
      portalLockClickBlocker = (e) => {
        const target = e.target;
        if (!target) return;
        if (target.closest && target.closest('#sqc-hud-container, #sqc-modal-overlay, #sqc-portal-lock-banner')) return;

        if (target.getAttribute?.('data-sqc-locked') === '1' || target.closest?.('[data-sqc-locked="1"]')) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          SubmissionHUD.showToast('🔒 Portal is locked: Candidate was already applied to this position in Apply-Flow.');
        }
      };
      window.addEventListener('click', portalLockClickBlocker, true);
      window.addEventListener('keydown', portalLockClickBlocker, true);
    }
  }

  function isJobAlreadyApplied() {
    if(currentSettings?.integrationMode==='applyflow'){
      const c=currentSettings.verifiedContext;
      return Boolean(c&&(c.duplicate?.confirmed===true||['APPLIED','SUBMITTED','ALREADY_APPLIED'].includes(c.status)||
        currentDuplicateRecord?.deliveryAcknowledged&&currentDuplicateRecord.profile_id===c.profileId&&currentDuplicateRecord.job_id===c.jobId));
    }
    let boundApplied = false;
    try {
      const bs = JSON.parse(sessionStorage.getItem('applyflow_bound_session') || '{}');
      const currentCanon = window.JobFormExtractor?.getCanonicalJobPath ? window.JobFormExtractor.getCanonicalJobPath(window.location.href) : '';
      const isMatch = Boolean(
        (bs.canonicalPath && currentCanon && (bs.canonicalPath === currentCanon || currentCanon.startsWith(bs.canonicalPath) || bs.canonicalPath.startsWith(currentCanon))) ||
        (bs.jobId && window.location.href.includes(bs.jobId))
      );
      if (isMatch && (bs.status === 'APPLIED' || bs.status === 'SUBMITTED' || bs.status === 'ALREADY_APPLIED')) {
        boundApplied = true;
      }
    } catch (_) {}

    return Boolean(
      boundApplied ||
      currentDuplicateRecord ||
      window.__SQC_APPLYFLOW_CONTEXT?.currentStatus === 'APPLIED' ||
      window.__SQC_APPLYFLOW_CONTEXT?.jobProfile?.status === 'APPLIED' ||
      window.__SQC_APPLYFLOW_CONTEXT?.status === 'APPLIED'
    );
  }

  function tryAutoRestore() {
    if(portalBlocked())return;
    if (!hasVerifiedContext()) return;
    if (!activeProfile) return;
    if (hasContextMismatchCheck()) {
      console.warn("[Submission Checker] Auto-restore aborted: Context profile mismatch between URL and active workstation candidate.");
      return;
    }
    if (isJobAlreadyApplied()) {
      console.log("[Submission Checker] Auto-restore suppressed: Job is already applied in Apply-Flow.");
      return;
    }
    if (currentSettings && currentSettings.autoAutofillOnPageLoad === false) {
      return; // Respect user preference to disable automatic form filling on page load
    }
    try {
      const res = JobFormExtractor.restoreSavedForm(activeProfile, currentSettings);
      if (currentSettings.autoAttachResume!==false && (activeProfile.resumeBase64 || SubmissionHUD.hasVerifiedResumeFile?.()) && (!activeProfile.resumeTailoringRequired || activeProfile.resumeIsTailored) &&
          (!currentExtractedData?.resume_uploaded || /^no file|^none|^not uploaded/i.test(currentExtractedData.resume_uploaded))) {
        SubmissionHUD.attachResumeToPortal(activeProfile.resumeText, activeProfile, null, {auto: true});
      }
      if (res && res.count > 0) {
        console.log(`[Submission Checker] Restored ${res.count} form fields from saved session / candidate profile.`);
      }
    } catch (err) {
      console.warn("[Submission Checker] Auto-restore notice:", err);
    }
  }

  function restoreFormManually() {
    if(portalBlocked())return {count:0};
    if (!requireVerifiedContext()) return { count: 0 };
    let res = { count: 0 };
    if (hasContextMismatchCheck() || (currentValidation?.errors || []).some(e => e.rule === 'CONTEXT_PROFILE_MISMATCH')) {
      SubmissionHUD.showToast("🚫 Autofill blocked: Active profile does not match the candidate assigned to this job in Apply-Flow.");
      SubmissionHUD.toggleDrawer(true);
      return res;
    }
    if (isJobAlreadyApplied()) {
      SubmissionHUD.showToast(`🛡️ This job is already marked as APPLIED in Apply-Flow for ${activeProfile.fullName}. Autofill is suppressed to prevent duplicate submission.`);
      return res;
    }
    if (activeProfile) {
      res = JobFormExtractor.restoreSavedForm(activeProfile, {...currentSettings,userInitiatedFill:true});
    }
    // Also broadcast restore trigger to any child iframes
    try {
      const iframes = document.querySelectorAll('iframe');
      iframes.forEach(f => {
        f.contentWindow?.postMessage({
          type: 'SQC_RESTORE_FORM_TRIGGER',
          profile: activeProfile,
          settings: currentSettings
        }, '*');
      });
    } catch (_) {}
    runExtractionAndValidation();
    return res;
  }

  function checkFastAppliedFromStorage(appliedJobs) {
    if(currentSettings?.integrationMode==='applyflow')return;
    if (!appliedJobs || typeof appliedJobs !== 'object') return;
    const currentUrl = window.location.href.split('?')[0].split('#')[0].toLowerCase()
      .replace(/\/(confirmation|confirm|thank-you|thanks|submitted|success|step\d+|form|review|apply)\b.*$/i, '')
      .replace(/\/[a-z]{2}(?:-[a-zA-Z]{2})?\//i, '/')
      .replace(/\/$/, '');
    
    const slugMatch = window.location.href.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const atsSlug = slugMatch ? slugMatch[0].toLowerCase() : '';
    const afParams = window.JobFormExtractor ? window.JobFormExtractor.extractApplyFlowParams() : {};
    const effectiveJobId = afParams.jobId || currentExtractedData?.portal_job_id || currentExtractedData?.req_id || '';

    const rec = (currentUrl && appliedJobs[currentUrl]) ||
                (atsSlug && appliedJobs[atsSlug]) ||
                (effectiveJobId && appliedJobs[effectiveJobId]);

    if (rec) {
      currentDuplicateRecord = rec;
      restrictPortalInteractions(true, rec);
      currentValidation.isAlreadyApplied = true;
      currentValidation.errors = (currentValidation.errors || []).filter(
        e => {
          const s = String(e.rule || '').toUpperCase();
          return !s.includes('REQUIRED') && !s.includes('EMPTY') && !s.includes('MISSING') && !s.includes('RESUME') && !s.includes('UNANSWERED') && !s.includes('FILE');
        }
      );
      currentValidation.isValid = currentValidation.errors.length === 0;

      if (!applyFlowContext) applyFlowContext = {};
      applyFlowContext.currentStatus = "APPLIED";
      applyFlowContext.status = "APPLIED";
      applyFlowContext.appliedAt = rec.appliedAt;

      SubmissionHUD.updateApplyFlowInfo(afParams, applyFlowContext);
      SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, currentDuplicateRecord);
      if (typeof SubmissionHUD.setAlreadyApplied === 'function') {
        SubmissionHUD.setAlreadyApplied(currentDuplicateRecord);
      }
      if (typeof SubmissionHUD.showVerificationBanner === 'function') {
        SubmissionHUD.showVerificationBanner({
          status: 'applied',
          candidateName: activeProfile?.fullName || rec.profile_assigned,
          appliedAt: rec.appliedAt,
          appliedBy: rec.applier_id,
          message: rec.message
        });
      }
      SubmissionHUD.updateDrawer(currentExtractedData, currentValidation);
    }
  }

  async function fetchConfig(force = false) {
    const sequence=++configSequence, requestedUrl=window.location.href;
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: "GET_CONFIG", force }, (res) => {
        if(sequence!==configSequence || requestedUrl!==window.location.href){resolve(null);return;}
        if (res && res.success) {
          const nextSession = res.settings?.verifiedContext?.applicationSessionId;
          const c = res.settings?.verifiedContext;
          const nextKey = c ? [c.applicationSessionId, c.applierId, c.profileAssignmentId, c.profileAssignmentVersion, c.profileId, c.profileVersion, c.jobId].join(':') : '';
          const changed = sessionStorage.getItem('sqc_verified_context_key') !== nextKey;
          if (changed || !nextSession) {
            liveSyncState=null;lastLiveSignature='';clearTimeout(liveSnapshotTimer);
            sessionScreenshots = [];
            currentDuplicateRecord = null;
            lastIframeExtractedData = null;
            currentExtractedData = null;
            applyFlowContext = null;
            window.__SQC_TAILORED_RESUME_DATA = null;
            window.__SQC_PERSISTED_AF_SESSION = null;
            for (let i = sessionStorage.length - 1; i >= 0; i--) {
              const key = sessionStorage.key(i);
              if (/^(applyflow_|sqc_)/.test(key || '')) sessionStorage.removeItem(key);
            }
          }
          activeProfile = res.activeProfile;
          window.__SQC_ACTIVE_PROFILE = activeProfile;
          currentSettings = res.settings;
          allProfiles = res.profiles || [];
          window.__SQC_CONTEXT_SETTINGS = currentSettings;
          applyFlowContext = res.applyFlowContext;
          window.__SQC_APPLYFLOW_CONTEXT = applyFlowContext;
          const verified = currentSettings.verifiedContext;
          if (verified) {
            sessionStorage.setItem('sqc_verified_context_key', nextKey);
            if (Array.isArray(res.sessionScreenshots)) sessionScreenshots = res.sessionScreenshots;
            // Overwrite URL-derived values with verified identity, never fill gaps from URL names.
            const authoritative = {
              job_id: verified.jobId, profile_id: verified.profileId,
              profile_name: activeProfile.fullName, applier_id: verified.applierId,
              applier_name: currentSettings.applierName,
              job_title: applyFlowContext?.jobTitle || '', company: applyFlowContext?.company || ''
            };
            for (const [key, value] of Object.entries(authoritative)) sessionStorage.setItem('applyflow_' + key, value);
          }
          if (res.persistedSession) {
            const currentCanon = window.JobFormExtractor?.getCanonicalJobPath ? window.JobFormExtractor.getCanonicalJobPath(window.location.href) : '';
            const psCanon = res.persistedSession.sourceUrl && window.JobFormExtractor?.getCanonicalJobPath ? window.JobFormExtractor.getCanonicalJobPath(res.persistedSession.sourceUrl) : '';
            const isMatch = Boolean(
              (psCanon && currentCanon && (psCanon === currentCanon || currentCanon.startsWith(psCanon) || psCanon.startsWith(currentCanon))) ||
              (res.persistedSession.jobId && window.location.href.includes(res.persistedSession.jobId))
            );

            if (isMatch) {
              window.__SQC_PERSISTED_AF_SESSION = res.persistedSession;
              // Hydrate sessionStorage from persisted tab session if current page stripped params/context across a multi-page redirect
              try {
                const ps = res.persistedSession;
                if (ps.jobId && !sessionStorage.getItem('applyflow_job_id')) sessionStorage.setItem('applyflow_job_id', ps.jobId);
                if (ps.profileId && !sessionStorage.getItem('applyflow_profile_id')) sessionStorage.setItem('applyflow_profile_id', ps.profileId);
                if (ps.profileName && !sessionStorage.getItem('applyflow_profile_name')) sessionStorage.setItem('applyflow_profile_name', ps.profileName);
                if (ps.applierId && !sessionStorage.getItem('applyflow_applier_id')) sessionStorage.setItem('applyflow_applier_id', ps.applierId);
                if (ps.jobTitle && ps.jobTitle !== 'Application Role' && !sessionStorage.getItem('applyflow_job_title')) {
                  sessionStorage.setItem('applyflow_job_title', ps.jobTitle);
                }
                if (ps.company && ps.company !== 'Employer' && !sessionStorage.getItem('applyflow_company')) {
                  sessionStorage.setItem('applyflow_company', ps.company);
                }
                if (ps.reqId && !sessionStorage.getItem('applyflow_req_id')) {
                  sessionStorage.setItem('applyflow_req_id', ps.reqId);
                }
                if (ps.sourceUrl && !sessionStorage.getItem('applyflow_original_job_url')) {
                  sessionStorage.setItem('applyflow_original_job_url', ps.sourceUrl);
                }
                if (ps.jdSalary && ps.jdSalary.has_jd_salary && !sessionStorage.getItem('applyflow_jd_salary')) {
                  sessionStorage.setItem('applyflow_jd_salary', JSON.stringify(ps.jdSalary));
                }

                if (Array.isArray(ps.screenshots) && ps.screenshots.length > 0) {
                  sessionScreenshots = ps.screenshots;
                }
              } catch (_) {}
            }
          }
          if (res.appliedJobs) {
            checkFastAppliedFromStorage(res.appliedJobs);
          }
          SubmissionHUD.init(allProfiles, activeProfile, currentSettings);
          if (SubmissionHUD.updateScreenshots) {
            SubmissionHUD.updateScreenshots(sessionScreenshots);
          }
          if (changed && nextSession) tryAutoRestore();
        } else {
          activeProfile = null;
          currentSettings = { integrationMode: 'applyflow', integrationState: 'UNAVAILABLE',
            integrationMessage: res?.error || 'SQC could not verify the ApplyFlow connection.', verifiedContext: null };
          window.__SQC_CONTEXT_SETTINGS = currentSettings;
          window.__SQC_ACTIVE_PROFILE = null;
          SubmissionHUD.init([], null, currentSettings);
        }
        resolve();
      });
    });
  }

  let duplicateCheckedUrl = null;
  let loggedAlreadyAppliedUrl = null;
  let applyFlowContext = null;
  let contextFetchedKey = null;

  let lastCapturedStep='';
  function persistApplicationStep(force=false){
    if(!hasVerifiedContext()||['APPLIED','SUBMITTED','ALREADY_APPLIED'].includes(currentDuplicateRecord?.status))return;
    const entries=currentExtractedData?.all_entries||[];if(!entries.length)return;
    const fields=entries.map((entry,index)=>({id:entry.element?.id||entry.element?.name||String(index),label:entry.label,type:entry.type,value:entry.value,required:entry.required||entry.is_required}));
    const label=detectCurrentStepLabel(),fingerprint=JSON.stringify([window.location.href,label,fields]);
    if(!force&&fingerprint===lastCapturedStep)return;lastCapturedStep=fingerprint;
    chrome.runtime.sendMessage({type:'SQC_CAPTURE_STEP',context:currentSettings.verifiedContext,label,fields},result=>{if(chrome.runtime.lastError||result?.success!==true){lastCapturedStep='';console.warn('[SQC] Step answers could not be saved:',result?.error||'Extension unavailable');}});
  }

  // Snapshot the current job context and cumulative form state before the page/DOM changes state or navigates
  function capturePreTransitionSnapshot() {
    if (!isCoreActive) return;
    try {
      if (window.JobFormExtractor) {
        currentExtractedData = window.JobFormExtractor.extractAllFields();
      }
      persistApplicationStep(true);
      const applyFlowParams = window.JobFormExtractor ? window.JobFormExtractor.extractApplyFlowParams() : {};
      const effectiveJobId = applyFlowParams.jobId || sessionStorage.getItem('applyflow_job_id') || window.__SQC_PERSISTED_AF_SESSION?.jobId || currentExtractedData?.portal_job_id || '';
      const effectiveProfileId = applyFlowParams.profileId || sessionStorage.getItem('applyflow_profile_id') || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || '';
      const effectiveProfileName = applyFlowParams.profileName || sessionStorage.getItem('applyflow_profile_name') || window.__SQC_PERSISTED_AF_SESSION?.profileName || activeProfile?.fullName || '';
      const effectiveApplierId = applyFlowParams.applierId || sessionStorage.getItem('applyflow_applier_id') || window.__SQC_PERSISTED_AF_SESSION?.applierId || currentSettings?.applierId || '';

      const jobTitle = currentExtractedData?.job_title || sessionStorage.getItem('applyflow_job_title') || '';
      const company = currentExtractedData?.company || sessionStorage.getItem('applyflow_company') || '';
      const reqId = currentExtractedData?.req_id || sessionStorage.getItem('applyflow_req_id') || '';
      const origUrl = sessionStorage.getItem('applyflow_original_job_url') || currentExtractedData?.job_url || window.location.href;
      const jdSalary = currentExtractedData?.jd_salary || null;
      const jdText = window.JobFormExtractor?.extractJdFullText() || '';

      let savedFormState = null;
      if (currentExtractedData) {
        const serializableEntries = (currentExtractedData.all_entries || []).map(({ element, ...rest }) => rest);
        savedFormState = {
          candidate_id: effectiveProfileId,
          candidate_first_name: currentExtractedData.candidate_first_name || '',
          candidate_last_name: currentExtractedData.candidate_last_name || '',
          candidate_name: currentExtractedData.candidate_name || '',
          email_entered: currentExtractedData.email_entered || '',
          phone_entered: currentExtractedData.phone_entered || '',
          salary_expected: currentExtractedData.salary_expected || '',
          salary_numeric: currentExtractedData.salary_numeric ?? null,
          resume_uploaded: currentExtractedData.resume_uploaded || '',
          resume_size: currentExtractedData.resume_size ?? null,
          total_fields_count: currentExtractedData.total_fields_count || 0,
          required_fields_count: currentExtractedData.required_fields_count || 0,
          optional_fields_count: currentExtractedData.optional_fields_count || 0,
          required_unanswered_count: currentExtractedData.required_unanswered_count || 0,
          all_entries: serializableEntries,
          screening_answers: currentExtractedData.screening_answers || {},
          job_title: jobTitle,
          company: company,
          req_id: reqId,
          portal_job_id: effectiveJobId,
          job_url: origUrl,
          jd_salary: jdSalary,
          jd_text: jdText
        };
      }

      const sessionPayload = {
        jobId: effectiveJobId,
        profileId: effectiveProfileId,
        profileName: effectiveProfileName,
        applierId: effectiveApplierId,
        jobTitle,
        company,
        reqId,
        jdSalary,
        jdText,
        savedFormState,
        sourceUrl: origUrl,
        timestamp: Date.now()
      };

      window.__SQC_PERSISTED_AF_SESSION = {
        ...(window.__SQC_PERSISTED_AF_SESSION || {}),
        ...sessionPayload
      };

      chrome.runtime.sendMessage({
        type: "PERSIST_REDIRECT_TRACKING",
        data: sessionPayload
      }, () => { if (chrome.runtime.lastError) {} });
    } catch (_) {}
  }

  // Detect human-readable label for the current wizard step or form section
  function detectCurrentStepLabel() {
    try {
      // 1. Check active wizard step indicators
      const activeStep = document.querySelector(
        '.wizard-step.active, [aria-current="step"], [data-automation-id*="progressBarActiveStep"], .step-item.active, .stepper-item.active, [data-step-active="true"]'
      );
      if (activeStep) {
        const text = (activeStep.innerText || activeStep.textContent || '').replace(/\s+/g, ' ').trim();
        if (text && text.length <= 65) return text;
      }

      // 2. Check visible section or wizard headings
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, [data-automation-id="pageHeaderTitle"]'))
        .filter(el => !el.closest('#sqc-hud-container, #sqc-modal-overlay') && el.offsetParent !== null);
      for (const h of headings) {
        const t = (h.innerText || h.textContent || '').replace(/\s+/g, ' ').trim();
        if (/^(step\s*\d+|my information|personal information|my experience|work experience|application questions|screening questions|voluntary disclosures|self.?identification|review|review & submit|confirmation|thank you)/i.test(t)) {
          return t.slice(0, 65);
        }
      }

      // 3. Check scroll position bucket for long single-page forms
      const scrollY = Math.round(window.scrollY || document.documentElement.scrollTop || 0);
      const vh = Math.max(window.innerHeight || 800, 500);
      const sectionNum = Math.floor(scrollY / Math.round(vh * 0.75)) + 1;
      return sectionNum > 1 ? `Application Form (Section ${sectionNum})` : 'Application Form (Step 1)';
    } catch (_) {
      return 'Application Form';
    }
  }

  // Downscale high-DPI screenshots to <= 1280px width JPEG for fast webhook transport
  function downscaleScreenshotDataUrl(dataUrl, maxWidth = 1280, quality = 0.68) {
    return new Promise((resolve) => {
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        resolve(dataUrl);
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          if (img.width <= maxWidth && dataUrl.length < 180000) {
            resolve(dataUrl);
            return;
          }
          const scale = Math.min(1, maxWidth / img.width);
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } catch (_) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  // Fallback visual form canvas renderer when chrome.tabs.captureVisibleTab is unavailable (e.g. standalone test bench or backgrounded tab)
  function renderFallbackFormCanvasSnapshot(stepLabel, trigger) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1100;
      canvas.height = 680;
      const ctx = canvas.getContext('2d');

      // Background
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Top browser/portal header bar
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(0, 0, canvas.width, 76);
      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 18px system-ui, -apple-system, sans-serif';
      const company = currentExtractedData?.company || sessionStorage.getItem('applyflow_company') || 'ATS Portal';
      const title = currentExtractedData?.job_title || sessionStorage.getItem('applyflow_job_title') || 'Job Application';
      const reqId = currentExtractedData?.req_id || sessionStorage.getItem('applyflow_req_id') || '';
      ctx.fillText(`${company} — ${title}${reqId ? ` (${reqId})` : ''}`, 28, 34);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '13px system-ui, -apple-system, sans-serif';
      ctx.fillText(`Step: ${stepLabel}   |   Trigger: ${trigger}   |   URL: ${window.location.href.slice(0, 78)}`, 28, 58);

      // Badge on top right
      ctx.fillStyle = trigger === 'FINAL_SUBMIT' ? '#10b981' : '#6366f1';
      ctx.beginPath();
      ctx.roundRect(canvas.width - 230, 20, 200, 36, 8);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
      ctx.fillText(trigger === 'FINAL_SUBMIT' ? '✓ SUBMITTED SNAPSHOT' : `📸 ${trigger}`, canvas.width - 214, 43);

      // Card container
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.roundRect(28, 96, canvas.width - 56, canvas.height - 124, 12);
      ctx.fill();

      // Step header inside card
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
      ctx.fillText(stepLabel, 52, 136);

      const entries = (currentExtractedData?.all_entries || []).filter(e => e.value && String(e.value).trim() !== '');
      ctx.font = '13px system-ui, -apple-system, sans-serif';
      ctx.fillStyle = '#64748b';
      ctx.fillText(`Captured ${entries.length} answered field(s) • Candidate: ${currentExtractedData?.candidate_name || activeProfile?.fullName || 'N/A'} • ${new Date().toLocaleTimeString()}`, 52, 160);

      // Divider
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(52, 174);
      ctx.lineTo(canvas.width - 52, 174);
      ctx.stroke();

      // Render 2-column grid of answered fields
      const maxItems = Math.min(entries.length, 12);
      const colWidth = (canvas.width - 130) / 2;
      for (let i = 0; i < maxItems; i++) {
        const entry = entries[i];
        const col = i % 2;
        const row = Math.floor(i / 2);
        const x = 52 + col * (colWidth + 26);
        const y = 192 + row * 68;

        // Field box
        ctx.fillStyle = '#f8fafc';
        ctx.strokeStyle = '#cbd5e1';
        ctx.beginPath();
        ctx.roundRect(x, y, colWidth, 54, 6);
        ctx.fill();
        ctx.stroke();

        // Label
        ctx.fillStyle = '#475569';
        ctx.font = 'bold 11px system-ui, -apple-system, sans-serif';
        const lbl = String(entry.question || 'Field').slice(0, 52);
        ctx.fillText(lbl + (entry.required ? ' *' : ''), x + 12, y + 19);

        // Value
        ctx.fillStyle = '#0f172a';
        ctx.font = '13px system-ui, -apple-system, sans-serif';
        const valStr = String(entry.value || '').slice(0, 56);
        ctx.fillText(valStr, x + 12, y + 40);
      }

      if (entries.length === 0) {
        ctx.fillStyle = '#64748b';
        ctx.font = '15px system-ui, -apple-system, sans-serif';
        ctx.fillText('Form page initialized — awaiting question answers.', 52, 230);
      }

      return canvas.toDataURL('image/jpeg', 0.82);
    } catch (_) {
      return null;
    }
  }

  // Capture a page screenshot and store it in the background tab session + local HUD gallery
  async function capturePageScreenshot(trigger = 'MANUAL', customLabel = '') {
    if (isCapturingScreenshot) return null;
    if (window !== window.top) return null; // Always capture from top window
    isCapturingScreenshot = true;

    const hudEl = document.getElementById('sqc-hud-container');
    const prevOpacity = hudEl ? hudEl.style.opacity : '';
    const prevTransition = hudEl ? hudEl.style.transition : '';

    try {
      const stepLabel = customLabel || detectCurrentStepLabel();
      const answeredCount = (currentExtractedData?.all_entries || []).filter(e => e.value && String(e.value).trim() !== '').length;
      const scrollY = Math.round(window.scrollY || document.documentElement.scrollTop || 0);

      // Briefly hide floating HUD so it never blocks form inputs in the screenshot
      if (hudEl && trigger !== 'FALLBACK_ONLY') {
        hudEl.style.transition = 'none';
        hudEl.style.opacity = '0';
        await new Promise(r => requestAnimationFrame(() => setTimeout(r, 35)));
      }

      const fallbackCanvasUrl = renderFallbackFormCanvasSnapshot(stepLabel, trigger);

      const res = await new Promise((resolve) => {
        if (!chrome?.runtime?.sendMessage) {
          resolve({ success: false });
          return;
        }
        chrome.runtime.sendMessage({
          type: 'CAPTURE_PAGE_SCREENSHOT',
          meta: {
            ...contextStamp(),
            trigger,
            step_label: stepLabel,
            page_url: window.location.href,
            scroll_y: scrollY,
            answered_count: answeredCount,
            total_fields_count: currentExtractedData?.total_fields_count || 0,
            form_fingerprint:window.SQCLiveProgress?.fingerprint(currentExtractedData)||'',
            job_id: sessionStorage.getItem('applyflow_job_id') || currentExtractedData?.portal_job_id || '',
            profile_id: sessionStorage.getItem('applyflow_profile_id') || activeProfile?.id || '',
            job_title: currentExtractedData?.job_title || sessionStorage.getItem('applyflow_job_title') || '',
            company: currentExtractedData?.company || sessionStorage.getItem('applyflow_company') || '',
            preCapturedDataUrl: fallbackCanvasUrl
          }
        }, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ success: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { success: false });
          }
        });
      });

      // Restore HUD visibility immediately
      if (hudEl) {
        hudEl.style.opacity = prevOpacity || '1';
        setTimeout(() => { if (hudEl) hudEl.style.transition = prevTransition; }, 50);
      }

      if (res && res.success && res.screenshot) {
        // Downscale if native captureVisibleTab returned a large 2x Retina image
        if (res.screenshot.data_url && res.screenshot.data_url.length > 180000) {
          res.screenshot.data_url = await downscaleScreenshotDataUrl(res.screenshot.data_url);
        }
        if(Array.isArray(res.screenshots))sessionScreenshots=res.screenshots;
        const existingIdx = sessionScreenshots.findIndex(s => s.id === res.screenshot.id);
        if (existingIdx >= 0) {
          sessionScreenshots[existingIdx] = res.screenshot;
        } else {
          sessionScreenshots.push(res.screenshot);
          if (sessionScreenshots.length > 8) {
            sessionScreenshots = sessionScreenshots.slice(sessionScreenshots.length - 8);
          }
        }
      } else if (fallbackCanvasUrl) {
        // Standalone Test Bench fallback if service worker wasn't reachable
        const shotObj = {
          id: `shot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          step_label: stepLabel,
          trigger,
          page_url: window.location.href,
          scroll_y: scrollY,
          answered_count: answeredCount,
          total_fields_count: currentExtractedData?.total_fields_count || 0,
          captured_at: new Date().toISOString(),
          data_url: fallbackCanvasUrl
        };
        sessionScreenshots.push(shotObj);
        if (sessionScreenshots.length > 8) {
          sessionScreenshots = sessionScreenshots.slice(sessionScreenshots.length - 8);
        }
      }

      if (window.SubmissionHUD && window.SubmissionHUD.updateScreenshots) {
        window.SubmissionHUD.updateScreenshots(sessionScreenshots);
      }
      streamLiveSnapshot(currentExtractedData,currentValidation);
      if (trigger === 'MANUAL' && window.SubmissionHUD) {
        window.SubmissionHUD.showToast(`📸 Page screenshot captured (${stepLabel})!`);
      }
      return res?.success&&res.screenshot?res.screenshot:sessionScreenshots[sessionScreenshots.length - 1] || null;
    } catch (err) {
      if (hudEl) hudEl.style.opacity = prevOpacity || '1';
      console.warn('[Submission Checker] Screenshot capture notice:', err);
      return null;
    } finally {
      isCapturingScreenshot = false;
    }
  }

  function deleteScreenshot(screenshotId) {
    sessionScreenshots = sessionScreenshots.filter(s => s.id !== screenshotId);
    if (window.SubmissionHUD && window.SubmissionHUD.updateScreenshots) {
      window.SubmissionHUD.updateScreenshots(sessionScreenshots);
    }
    try {
      chrome.runtime.sendMessage({
        type: 'DELETE_SESSION_SCREENSHOT',
        screenshotId
      }, () => { if (chrome.runtime.lastError) {} });
    } catch (_) {}
  }

  // Automatically schedule a screenshot when questions on the current step/scroll view are answered
  function scheduleAutoScreenshotOnQuestionsAnswered() {
    if (window !== window.top) return;
    if (screenshotDebounceTimer) clearTimeout(screenshotDebounceTimer);
    screenshotDebounceTimer = setTimeout(() => {
      try {
        const entries = currentExtractedData?.all_entries || [];
        const answeredEntries = entries.filter(e => e.value && String(e.value).trim() !== '');
        if (answeredEntries.length === 0) return;

        const stepLabel = detectCurrentStepLabel();
        const signature=JSON.stringify([contextStamp(),window.location.href.split('#')[0],stepLabel,window.SQCLiveProgress?.fingerprint(currentExtractedData)||answeredEntries.length]);
        if(capturedFormStates.has(signature))return;
        capturedFormStates.add(signature);
        if(capturedFormStates.size>100)capturedFormStates.delete(capturedFormStates.values().next().value);
        capturePageScreenshot('QUESTIONS_ANSWERED', stepLabel).then(shot=>{if(!shot)capturedFormStates.delete(signature);});
      } catch (_) {}
    }, 1400);
  }

  function syncApplyFlowContext() {
    if (currentSettings?.integrationMode === 'applyflow') {
      SubmissionHUD.updateApplyFlowInfo(currentSettings.verifiedContext ? {
        jobId: currentSettings.verifiedContext.jobId, profileId: currentSettings.verifiedContext.profileId,
        applierId: currentSettings.verifiedContext.applierId
      } : {}, applyFlowContext);
      return;
    }
    const params = JobFormExtractor.extractApplyFlowParams();
    const jobId = params.jobId || sessionStorage.getItem('applyflow_job_id') || window.__SQC_PERSISTED_AF_SESSION?.jobId || '';
    const profileId = params.profileId || sessionStorage.getItem('applyflow_profile_id') || window.__SQC_PERSISTED_AF_SESSION?.profileId || '';
    const profileName = params.profileName || sessionStorage.getItem('applyflow_profile_name') || window.__SQC_PERSISTED_AF_SESSION?.profileName || '';
    const applierId = params.applierId || sessionStorage.getItem('applyflow_applier_id') || window.__SQC_PERSISTED_AF_SESSION?.applierId || '';

    params.jobId = jobId;
    params.profileId = profileId;
    params.profileName = profileName;
    params.applierId = applierId;

    // If active params or job context are detected on this page, persist them to background tab session
    if (jobId || profileId || currentExtractedData?.req_id || (currentExtractedData?.job_title && currentExtractedData?.job_title !== 'Application Role')) {
      try {
        chrome.runtime.sendMessage({
          type: "PERSIST_REDIRECT_TRACKING",
          data: {
            jobId,
            profileId: profileId || activeProfile?.id || '',
            profileName: profileName || activeProfile?.fullName || '',
            applierId: applierId || currentSettings?.applierId || '',
            jobTitle: currentExtractedData?.job_title || sessionStorage.getItem('applyflow_job_title') || '',
            company: currentExtractedData?.company || sessionStorage.getItem('applyflow_company') || '',
            reqId: currentExtractedData?.req_id || sessionStorage.getItem('applyflow_req_id') || '',
            jdSalary: currentExtractedData?.jd_salary || null,
            jdText: window.JobFormExtractor?.extractJdFullText() || '',
            sourceUrl: sessionStorage.getItem('applyflow_original_job_url') || currentExtractedData?.job_url || window.location.href,
            timestamp: Date.now()
          }
        }, () => { if (chrome.runtime.lastError) {} });
      } catch (_) {}
    }

    SubmissionHUD.updateApplyFlowInfo(params, applyFlowContext);

    if (!jobId && !profileId && !window.location.href) return;
    const cleanJobUrl = window.location.href.split('?')[0].split('#')[0];
    const key = `${jobId || ''}_${profileId || activeProfile?.id || ''}_${cleanJobUrl}`;
    if (contextFetchedKey === key) return;
    contextFetchedKey = key;

    getApplyFlowServerUrl().then((serverUrl) => {
      chrome.runtime.sendMessage({
        type: "FETCH_APPLYFLOW_CONTEXT",
        serverUrl,
        jobId,
        profileId: profileId || activeProfile?.id || '',
        profileName: profileName || activeProfile?.fullName || '',
        url: window.location.href
      }, (res) => {
        if (res && res.success && res.data) {
          applyFlowContext = res.data;
          window.__SQC_APPLYFLOW_CONTEXT = applyFlowContext;
          if (applyFlowContext.jobTitle || applyFlowContext.title) {
            try { sessionStorage.setItem('applyflow_job_title', applyFlowContext.jobTitle || applyFlowContext.title); } catch (_) {}
          }
          if (applyFlowContext.company || applyFlowContext.companyName) {
            try { sessionStorage.setItem('applyflow_company', applyFlowContext.company || applyFlowContext.companyName); } catch (_) {}
          }

          const afStatus = (applyFlowContext.currentStatus || applyFlowContext.jobProfile?.status || applyFlowContext.status || applyFlowContext.job_status || '').toUpperCase();
          if (afStatus === 'APPLIED' || afStatus === 'SUBMITTED' || afStatus === 'ALREADY_APPLIED') {
            currentDuplicateRecord = {
              appliedAt: applyFlowContext.appliedAt || applyFlowContext.jobProfile?.appliedAt || new Date().toISOString(),
              status: afStatus,
              profile_assigned: applyFlowContext.profile?.name || applyFlowContext.profileName || activeProfile?.fullName,
              applier_id: applyFlowContext.applier?.id || applyFlowContext.assignedApplier?.id,
              message: `Candidate was already applied in Apply-Flow on ${applyFlowContext.appliedAt ? new Date(applyFlowContext.appliedAt).toLocaleDateString() : 'earlier date'}.`
            };

            currentValidation.isAlreadyApplied = true;
            currentValidation.errors = (currentValidation.errors || []).filter(
              e => e.rule !== 'REQUIRED_FIELD_UNANSWERED' && e.rule !== 'RESUME_MISSING'
            );
            currentValidation.isValid = currentValidation.errors.length === 0;

            try {
              const rawB = sessionStorage.getItem('applyflow_bound_session');
              const b = rawB ? JSON.parse(rawB) : {};
              b.status = afStatus;
              b.appliedAt = currentDuplicateRecord.appliedAt;
              b.profileName = currentDuplicateRecord.profile_assigned;
              if (applyFlowContext.jobId || applyFlowContext.job?.id) {
                b.jobId = applyFlowContext.jobId || applyFlowContext.job?.id;
              }
              sessionStorage.setItem('applyflow_bound_session', JSON.stringify(b));
            } catch (_) {}

            SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, currentDuplicateRecord);
            if (typeof SubmissionHUD.setAlreadyApplied === 'function') {
              SubmissionHUD.setAlreadyApplied(currentDuplicateRecord);
            }
          }

          SubmissionHUD.updateApplyFlowInfo(params, applyFlowContext);
          SubmissionHUD.updateDrawer(currentExtractedData, currentValidation);
        }
      });
    });
  }

  function attachApplyFlowJobId(input) {
    if (!input) return;
    let jobId = input.trim();
    let profileId = '';
    let profileName = '';
    let applierId = '';

    // If input is a full URL or hash string containing parameters
    if (input.includes('http') || input.includes('#') || input.includes('?')) {
      try {
        const u = new URL(input.startsWith('http') ? input : `https://dummy.com/${input.startsWith('/') ? '' : '/'}${input}`);
        const searchParams = u.searchParams;
        const rawHash = (u.hash || '').replace(/^#/, '');
        const hashQuery = rawHash.includes('?') ? rawHash.slice(rawHash.indexOf('?') + 1) : rawHash;
        const hashParams = new URLSearchParams(hashQuery);
        const getP = (k) => searchParams.get(k) || hashParams.get(k) || '';

        jobId = getP('job_id') || getP('sqc_job_id') || getP('portal_job_id') || jobId;
        profileId = getP('profile_id') || getP('sqc_profile_id') || getP('candidate_id') || '';
        profileName = getP('profile_name') || getP('candidate_name') || '';
        applierId = getP('applier_id') || getP('sqc_applier_id') || '';
      } catch (_) {}
    }

    if (jobId) sessionStorage.setItem('applyflow_job_id', jobId);
    if (profileId) sessionStorage.setItem('applyflow_profile_id', profileId);
    if (profileName) sessionStorage.setItem('applyflow_profile_name', profileName);
    if (applierId) sessionStorage.setItem('applyflow_applier_id', applierId);

    // Persist to background storage so all newly opened sub-tabs receive this context
    try {
      chrome.runtime.sendMessage({
        type: "PERSIST_REDIRECT_TRACKING",
        data: {
          jobId,
          profileId: profileId || activeProfile?.id || '',
          profileName: profileName || activeProfile?.fullName || '',
          applierId: applierId || currentSettings?.applierId || '',
          sourceUrl: window.location.href,
          timestamp: Date.now()
        }
      }, () => { if (chrome.runtime.lastError) {} });
    } catch (_) {}

    contextFetchedKey = null;
    syncApplyFlowContext();
    runExtractionAndValidation();
  }

  let loggedAlreadyAppliedJobKey = null;
  let loggedSuccessJobKey = null;
  let submissionStore;try{submissionStore=window.sessionStorage;}catch(_){}
  const submissionDelivery=window.SQCSubmissionDelivery.create({store:submissionStore});
  function submissionKey(){const c=currentSettings?.verifiedContext;return c?JSON.stringify([c.applicationSessionId,c.applierId,c.profileAssignmentId,c.profileAssignmentVersion,c.profileId,c.jobId]):'';}

  async function handleSubmissionSuccessNotice(data, val) {
    if (!data || !data.is_submission_success) return;

    // The extractor checks live controls. total_fields_count deliberately retains
    // previous steps' fields and must never veto a real confirmation page.
    const jobKey=submissionKey(),observedUrl=window.location.href;
    const proof=()=>hasVerifiedContext()&&submissionKey()===jobKey&&window.location.href===observedUrl&&JobFormExtractor.detectSubmissionSuccess().is_success===true;
    if(!proof())return;

    if (loggedSuccessJobKey === jobKey) return;


    console.log("[Submission Checker] Verified submission confirmation on page! Logging to Apply-Flow...", data.submission_success_message);
    const res = await submissionDelivery.check({key:jobKey,proof,send:async eventId=>{
      // The lease is already valid; the worker performs final backend validation.
      // A second forced session/context round trip only delays the same event.
      if(!proof())return {success:false,reason:'PORTAL_CONFIRMATION_REQUIRED'};
      return logPayloadToBackend('PASSED',val,false,eventId);
    }});
    if (!res?.success) return;
    if(submissionKey()!==jobKey)return;
    loggedSuccessJobKey=jobKey;
    SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, { status: "SUBMITTED", message: data.submission_success_message });
    SubmissionHUD.showToast(`🎉 Application submitted & logged to Apply-Flow! (${data.submission_success_message || 'Confirmed'})`);
  }

  async function handleAlreadyAppliedNotice(data, val) {
    if (!data || !data.is_already_applied) return;

    const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
    const effectiveJobId = sessionStorage.getItem('applyflow_job_id') || applyFlowParams.jobId || window.__SQC_PERSISTED_AF_SESSION?.jobId || data.portal_job_id || data.req_id || "";
    const effectiveProfileId = sessionStorage.getItem('applyflow_profile_id') || applyFlowParams.profileId || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || "";
    const jobKey = `${effectiveJobId}_${effectiveProfileId}_${window.location.hostname}`;

    if (loggedAlreadyAppliedJobKey === jobKey) return;

    // Protection check: If this job was already successfully SUBMITTED / APPLIED in Apply-Flow, do not downgrade
    const existingStatus = (applyFlowContext?.status || applyFlowContext?.job_status || '').toUpperCase();
    if (existingStatus === 'SUBMITTED' || existingStatus === 'APPLIED') {
      return;
    }

    loggedAlreadyAppliedJobKey = jobKey;

    const res = await logPayloadToBackend("ALREADY_APPLIED", val, false);
    if (!res?.success) return;
    SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, { status: "ALREADY_APPLIED", message: data.already_applied_message });
    SubmissionHUD.showToast("📌 Portal indicates you already applied: Status synced to Apply-Flow as Already Applied!");
  }

  let lastCheckedCompany = '';
  let lastCheckedTitle = '';

  function checkDuplicateJob(data) {
    if (!data || !activeProfile) return;
    const currentUrl = window.location.href.split('?')[0];
    const company = (data.company || '').trim();
    const jobTitle = (data.job_title || '').trim();

    // Check placeholder values
    const isPlaceholderCompany = !company || /^(employer|company|unknown)$/i.test(company);
    const isPlaceholderTitle = !jobTitle || /^(application role|job opening|position|role|job title)$/i.test(jobTitle);

    const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
    const effectiveJobId = applyFlowParams.jobId || data.portal_job_id || data.req_id || '';

    // GUARD: If we have NO genuine job identity (no jobId, and company or title is a placeholder),
    // DEFER verification! Do not ping ApplyFlow with dummy placeholders and get a false negative!
    if (!effectiveJobId && (isPlaceholderCompany || isPlaceholderTitle)) {
      console.log("[Submission Checker] Deferring duplicate check: DOM job metadata not settled yet (waiting for real company & title).");
      return;
    }

    const checkKey = `${currentUrl}_${activeProfile.id}_${isPlaceholderCompany ? '' : company}_${isPlaceholderTitle ? '' : jobTitle}_${effectiveJobId}`;

    if (duplicateCheckedUrl === checkKey) return;
    if (duplicateCheckedUrl && company === lastCheckedCompany && jobTitle === lastCheckedTitle && (company || jobTitle)) return;

    duplicateCheckedUrl = checkKey;
    lastCheckedCompany = company;
    lastCheckedTitle = jobTitle;

    // Surface verifying overlay as extension pings ApplyFlow
    if (window.SubmissionHUD?.showVerificationBanner) {
      SubmissionHUD.showVerificationBanner({
        status: 'verifying',
        candidateName: activeProfile.fullName
      });
    }

    getApplyFlowServerUrl().then((serverUrl) => {
      chrome.runtime.sendMessage({
        type: "CHECK_DUPLICATE_JOB",
        serverUrl,
        candidateId: activeProfile.id,
        candidateName: activeProfile.fullName,
        jobUrl: window.location.href,
        company: isPlaceholderCompany ? '' : company,
        jobTitle: isPlaceholderTitle ? '' : jobTitle,
        reqId: data.req_id,
        jobId: effectiveJobId
      }, (res) => {
        if (!res) return;

        // Persist matched ApplyFlow identifiers if returned
        if (res.job?.id && !sessionStorage.getItem('applyflow_job_id')) {
          sessionStorage.setItem('applyflow_job_id', res.job.id);
        }
        if (res.candidate?.profile_id && !sessionStorage.getItem('applyflow_profile_id')) {
          sessionStorage.setItem('applyflow_profile_id', res.candidate.profile_id);
        }
        if (res.candidate?.profile_name && !sessionStorage.getItem('applyflow_profile_name')) {
          sessionStorage.setItem('applyflow_profile_name', res.candidate.profile_name);
        }

        const isApplied = Boolean(
          res.already_applied ||
          res.has_applied ||
          res.can_apply === false ||
          res.jobStatus === 'APPLIED' ||
          res.status === 'APPLIED' ||
          res.candidate?.status_for_candidate === 'APPLIED'
        );

        if (isApplied) {
          currentDuplicateRecord = res.existingRecord || {
            appliedAt: res.candidate?.applied_at || res.appliedAt || new Date().toISOString(),
            applier_id: res.candidate?.assigned_applier || res.candidate?.applied_by || res.applier,
            profile_assigned: res.candidate?.profile_name || activeProfile?.fullName,
            candidate: res.candidate,
            job: res.job,
            message: res.message || `Already applied in Apply-Flow for ${activeProfile.fullName}`
          };

          currentValidation.isAlreadyApplied = true;
          currentValidation.errors = (currentValidation.errors || []).filter(
            e => e.rule !== 'REQUIRED_FIELD_UNANSWERED' && e.rule !== 'RESUME_MISSING'
          );
          currentValidation.isValid = currentValidation.errors.length === 0;

          try {
            const rawB = sessionStorage.getItem('applyflow_bound_session');
            const b = rawB ? JSON.parse(rawB) : {};
            b.status = 'APPLIED';
            b.appliedAt = currentDuplicateRecord.appliedAt;
            b.profileName = currentDuplicateRecord.profile_assigned;
            if (res.job?.id) b.jobId = res.job.id;
            sessionStorage.setItem('applyflow_bound_session', JSON.stringify(b));
          } catch (_) {}

          // Safeguard: Disable auto-fill on reload to prevent accidental duplicate submission
          if (currentSettings) {
            currentSettings.autoAutofillOnPageLoad = false;
          }

          if (!applyFlowContext) applyFlowContext = {};
          applyFlowContext.currentStatus = "APPLIED";
          applyFlowContext.status = "APPLIED";
          if (res.job) applyFlowContext.job = res.job;
          if (res.candidate) applyFlowContext.profile = res.candidate;
          applyFlowContext.appliedAt = currentDuplicateRecord.appliedAt;

          SubmissionHUD.updateApplyFlowInfo(JobFormExtractor.extractApplyFlowParams(), applyFlowContext);
          SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, currentDuplicateRecord);
          if (typeof SubmissionHUD.setAlreadyApplied === 'function') {
            SubmissionHUD.setAlreadyApplied(currentDuplicateRecord);
          }
          restrictPortalInteractions(true, currentDuplicateRecord);
          SubmissionHUD.updateDrawer(currentExtractedData, currentValidation);

          const dateStr = currentDuplicateRecord.appliedAt || '';
          const byUser = currentDuplicateRecord.applier_id || '';
          const candName = currentDuplicateRecord.profile_assigned || activeProfile?.fullName || 'Candidate';
          const formattedDate = dateStr ? new Date(dateStr).toLocaleDateString() : '';
          const toastMsg = formattedDate
            ? `⚠️ ALREADY APPLIED on ${formattedDate}${byUser ? ` by ${byUser}` : ''} for ${candName}`
            : `⚠️ ALREADY APPLIED for ${candName}`;
          SubmissionHUD.showToast(toastMsg);

          if (window.SubmissionHUD?.showVerificationBanner) {
            SubmissionHUD.showVerificationBanner({
              status: 'applied',
              candidateName: activeProfile.fullName,
              appliedAt: currentDuplicateRecord.appliedAt,
              appliedBy: currentDuplicateRecord.applier_id,
              message: currentDuplicateRecord.message
            });
          }
        } else {
          // Connected & verified from ApplyFlow: job is available to apply
          currentDuplicateRecord = null;
          currentValidation.isAlreadyApplied = false;
          SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, null);
          if (typeof SubmissionHUD.clearAlreadyApplied === 'function') {
            SubmissionHUD.clearAlreadyApplied();
          }
          restrictPortalInteractions(false);

          if (window.SubmissionHUD?.showVerificationBanner) {
            SubmissionHUD.showVerificationBanner({
              status: 'verified',
              candidateName: activeProfile.fullName
            });
          }
          if (!applyFlowContext) {
            applyFlowContext = {
              job: res.job,
              jobId: res.job?.id,
              companyName: res.job?.company_name || company,
              roleTitle: res.job?.role_title || jobTitle,
              currentStatus: "PENDING",
              profile: res.candidate
            };
            SubmissionHUD.updateApplyFlowInfo(JobFormExtractor.extractApplyFlowParams(), applyFlowContext);
          }
        }
      });
    });
  }

  let hasAlertedContextMismatch = false;
  function checkAndAlertContextMismatch(val, data) {
    if (hasAlertedContextMismatch) return;
    const hasMismatch = Boolean((val?.errors || []).some(e => e.rule === 'CONTEXT_PROFILE_MISMATCH'));
    if (hasMismatch) {
      hasAlertedContextMismatch = true;
      const af = JobFormExtractor?.extractApplyFlowParams?.() || {};
      const targetName = af.profileName || data?.target_profile_name || sessionStorage.getItem('applyflow_profile_name') || 'assigned candidate';
      SubmissionHUD.showToast(`⚠️ Context Mismatch: Job is assigned to ${targetName}, but active station is ${activeProfile?.fullName || 'unassigned'}.`);
    }
  }

  let confirmationRecovery=null,lastConfirmationRecovery=0;
  function recoverConfirmationContext(){
    if(confirmationRecovery||!currentSettings?.verifiedContext||Date.now()-lastConfirmationRecovery<5000||!JobFormExtractor.detectSubmissionSuccess().is_success)return;
    lastConfirmationRecovery=Date.now();
    confirmationRecovery=fetchConfig().then(()=>{if(hasVerifiedContext())runExtractionAndValidation();}).finally(()=>{confirmationRecovery=null;});
  }

  // Synchronous extraction and validation
  function runExtractionAndValidation() {
    if (!isCoreActive) return;
    portalBlocked();
    try {
      if (!hasVerifiedContext()) {
        recoverConfirmationContext();
        currentExtractedData = null;
        currentValidation = JobFormValidator.validate({}, null, currentSettings || { integrationMode: 'applyflow' });
        SubmissionHUD.updateDrawer({}, currentValidation);
        SubmissionHUD.updateFieldHighlights(new Map());
        return;
      }
      currentExtractedData = JobFormExtractor.extractAllFields();
      if (window === window.top) {
        if ((!currentExtractedData || currentExtractedData.total_fields_count === 0) && lastIframeExtractedData && lastIframeExtractedData.total_fields_count > 0) {
          currentExtractedData = lastIframeExtractedData;
        }
        // Tell child iframes to re-extract so dynamic form wizard steps update immediately
        try {
          document.querySelectorAll('iframe').forEach(f => {
            f.contentWindow?.postMessage({ type: 'SQC_TRIGGER_EXTRACTION' }, '*');
          });
        } catch (_) {}
      }
      currentValidation = JobFormValidator.validate(currentExtractedData, activeProfile, currentSettings);

      // Preserve already applied state across DOM mutation passes
      let boundApplied = false;
      try {
        const rawBound = sessionStorage.getItem('applyflow_bound_session');
        if (rawBound) {
          const bs = JSON.parse(rawBound);
          const currentCanon = window.JobFormExtractor?.getCanonicalJobPath ? window.JobFormExtractor.getCanonicalJobPath(window.location.href) : '';
          const isMatch = Boolean(
            (bs.canonicalPath && currentCanon && (bs.canonicalPath === currentCanon || currentCanon.startsWith(bs.canonicalPath) || bs.canonicalPath.startsWith(currentCanon))) ||
            (bs.jobId && window.location.href.includes(bs.jobId))
          );
          if (isMatch && bs && (bs.status === 'APPLIED' || bs.status === 'SUBMITTED' || bs.status === 'ALREADY_APPLIED')) {
            boundApplied = true;
            if (!currentDuplicateRecord) {
              currentDuplicateRecord = {
                appliedAt: bs.appliedAt || new Date().toISOString(),
                status: bs.status,
                profile_assigned: bs.profileName || activeProfile?.fullName,
                applier_id: bs.applierId,
                message: `Candidate was already applied in Apply-Flow on ${bs.appliedAt ? new Date(bs.appliedAt).toLocaleDateString() : 'earlier date'}.`
              };
            }
          }
        }
      } catch (_) {}

      const isAfApplied = Boolean(
        applyFlowContext && (
          applyFlowContext.currentStatus === 'APPLIED' ||
          applyFlowContext.status === 'APPLIED' ||
          applyFlowContext.jobProfile?.status === 'APPLIED'
        )
      );

      if (currentDuplicateRecord || currentValidation?.isAlreadyApplied || currentExtractedData?.is_already_applied || boundApplied || isAfApplied) {
        currentValidation.isAlreadyApplied = true;
        currentValidation.errors = (currentValidation.errors || []).filter(
          e => {
            const s = String(e.rule || '').toUpperCase();
            return !s.includes('REQUIRED') && !s.includes('EMPTY') && !s.includes('MISSING') && !s.includes('RESUME') && !s.includes('UNANSWERED') && !s.includes('FILE');
          }
        );
        currentValidation.isValid = currentValidation.errors.length === 0;
      }

      // Sync Apply-Flow tracking & context
      syncApplyFlowContext();

      // Check for previously submitted duplicate in backend
      checkDuplicateJob(currentExtractedData);

      // Auto-sync already applied state to Apply-Flow backend if detected on portal
      handleAlreadyAppliedNotice(currentExtractedData, currentValidation);

      // Auto-detect and handle confirmed submission (Rippling, Ashby, Greenhouse, Lever, Workday, etc.)
      persistApplicationStep();
      handleSubmissionSuccessNotice(currentExtractedData, currentValidation);

      // Update Floating HUD
      SubmissionHUD.updateDrawer(currentExtractedData, currentValidation);

      // Alert applier immediately if there is a candidate context mismatch
      checkAndAlertContextMismatch(currentValidation, currentExtractedData);

      // Update glowing outlines on page
      SubmissionHUD.updateFieldHighlights(currentValidation.fieldErrorMap);

      // Highlight CAPTCHAs & human checks
      highlightCaptchaChallenge(currentExtractedData?.captcha_detected);

      // Stream live field snapshot to backend
      streamLiveSnapshot(currentExtractedData, currentValidation);

      // If running inside a child frame, relay extracted fields to top window for the unified HUD
      if (window !== window.top && currentExtractedData) {
        try {
          window.top.postMessage({
            type: 'SQC_IFRAME_EXTRACTED_DATA',
            data: currentExtractedData,
            validation: currentValidation
          }, '*');
        } catch (_) {}
      }
    } catch (err) {
      console.error("[Submission Checker] Extraction error:", err);
    }
  }

  function streamLiveSnapshot(data, val) {
    if(data?.is_submission_success){clearTimeout(liveSnapshotTimer);return;}
    if (!data||!hasVerifiedContext()||isJobAlreadyApplied()||portalBlocked())return;

    // Stream snapshot if there are any detected form fields, candidate details, or already applied notice
    const hasData = window.SQCLiveProgress?.hasData(data)===true;

    if (!hasData) {
      clearTimeout(liveSnapshotTimer);
      return; // Skip empty outer wrapper frames
    }
    const entries=window.SQCLiveProgress.entries(data),identity=JSON.stringify(contextStamp()),url=window.location.href;
    const signature=JSON.stringify([identity,url,entries,data.resume_uploaded,sessionScreenshots.length,val?.errors?.length]);
    if(signature===lastLiveSignature)return;
    clearTimeout(liveSnapshotTimer);
    liveSnapshotTimer=setTimeout(()=>{
    if(!hasVerifiedContext()||isJobAlreadyApplied()||currentExtractedData?.is_submission_success||url!==window.location.href||identity!==JSON.stringify(contextStamp()))return;
    lastLiveSignature=signature;lastLiveSentAt=Date.now();liveSyncState={status:'SYNCING',at:new Date().toISOString()};
    try {
      const sentScreenshotIds=new Set(sessionScreenshots.map(shot=>shot.id));
      chrome.runtime.sendMessage({
        type: "DISPATCH_LIVE_FEEDBACK",
        payload: {
          ...contextStamp(),
          applier_id: currentSettings?.applierId || "Applier",
          candidate_id: activeProfile?.id,
          profile_assigned: activeProfile?.fullName || "Unassigned",
          portal_job_id: data.portal_job_id || "",
          job_id: data.portal_job_id || data.req_id || "",
          // Explicitly flag telemetry as PENDING (not a final submission)
          is_final_submission: false,
          job_status: "PENDING",
          validation_status: "IN_PROGRESS",
          extracted_data: {
            candidate_name: data.candidate_name,
            candidate_first_name: data.candidate_first_name,
            candidate_last_name: data.candidate_last_name,
            email_entered: data.email_entered,
            phone_entered: data.phone_entered,
            job_title: data.job_title,
            company: data.company,
            req_id: data.req_id,
            portal_job_id: data.portal_job_id || "",
            ats_domain: data.ats_domain,
            resume_uploaded: data.resume_uploaded,
            salary_expected: data.salary_expected,
            total_fields_count: data.total_fields_count,
            required_fields_count: data.required_fields_count,
            optional_fields_count: data.optional_fields_count,
            required_unanswered_count: data.required_unanswered_count,
            is_already_applied: data.is_already_applied,
            already_applied_message: data.already_applied_message,
            screenshots_count: sessionScreenshots.length,
            all_entries: entries
          },
          screenshots: sessionScreenshots,
          is_valid: val?.isValid,
          error_count: val?.errors?.length || 0,
          timestamp: new Date().toISOString()
        }
      }, response => {
        if(chrome.runtime.lastError||!response?.success){lastLiveSignature='';liveSyncState={status:'FAILED',message:response?.error||'Live sync failed'};}
        else {liveSyncState={status:response.skipped?'PAUSED':'IN_PROGRESS',remoteStatus:response.applyFlowStatus||'IN_PROGRESS',at:new Date().toISOString()};if(!response.skipped)for(const shot of sessionScreenshots)if(sentScreenshotIds.has(shot.id))shot.synced_at=liveSyncState.at;}
      });
    } catch (_) {}
    },Math.max(500,1500-(Date.now()-lastLiveSentAt)));
  }

  function scheduleLiveExtraction() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      tryAutoRestore();
      runExtractionAndValidation();
    }, 80);
  }

  // 1. BIND REAL-TIME FORM INPUT TRACKING
  function bindLiveFormTracking() {
    const events = ['input', 'change', 'paste', 'keyup', 'drop', 'blur'];
    events.forEach(evt => {
      window.addEventListener(evt, (e) => {
        // Ignore events inside our HUD
        if (e.target && e.target.closest && e.target.closest('#sqc-hud-container, #sqc-modal-overlay')) return;
        if (e.isTrusted && (evt === 'input' || evt === 'change') && e.target && e.target.dataset) {
          const val = typeof e.target.value === 'string' ? e.target.value.trim() : '';
          if (val === '' && e.target.type !== 'checkbox' && e.target.type !== 'radio' && e.target.type !== 'file') {
            e.target.dataset.sqcUserCleared = 'true';
          } else if (val !== '') {
            delete e.target.dataset.sqcUserCleared;
          }
        }
        scheduleLiveExtraction();
        if (evt === 'change' || evt === 'blur' || evt === 'drop') {
          scheduleAutoScreenshotOnQuestionsAnswered();
        }
      }, true); // Capture phase ensures we hear it immediately
    });

    // Also capture a new section screenshot when user scrolls down a long form after answering questions
    window.addEventListener('scroll', () => {
      if ((currentExtractedData?.total_fields_count || 0) > 0) {
        scheduleAutoScreenshotOnQuestionsAnswered();
      }
    }, { passive: true });

    // Auto-helper: When applier clicks "UPLOAD A RESUME/CV" on TTC Portals, Taleo, etc.
    window.addEventListener('click', (e) => {
      if(currentSettings?.integrationMode==='applyflow')return; // Native picker clicks must not start a second extension upload.
      const target = e.target;
      if (!target || (target.closest && target.closest('#sqc-hud-container, #sqc-modal-overlay'))) return;
      const trigger = e.target.closest('button, a, label, [role="button"], div, li, span') || e.target;
      const text = (trigger.innerText || trigger.textContent || trigger.value || '').trim().replace(/\s+/g, ' ').toLowerCase();
      if (/upload (a\s*)?(resume|cv)/i.test(text) ||
          /select\s*(a\s*)?(resume|cv|file)/i.test(text) ||
          /browse\s*(resume|file|document)?/i.test(text) ||
          (/\bupload\b.*\b(resume|cv)\b/i.test(text) && text.length < 50)) {
        console.log("[SQC] Portal resume upload option clicked:", text);
        const tailoredText = activeProfile?.resumeText || '';
        if (activeProfile && window.SubmissionHUD?.downloadResumeFile) {
          const candName = activeProfile.fullName || 'Candidate';
          const now = Date.now();
          const lastDl = parseInt(sessionStorage.getItem(`sqc_last_dl_${activeProfile.id}`) || '0', 10);
          if (now - lastDl > 8000) {
            const filename = window.SubmissionHUD.downloadResumeFile(tailoredText, activeProfile, { silent: true });
            if (filename) {
              sessionStorage.setItem(`sqc_last_dl_${activeProfile.id}`, String(now));
              SubmissionHUD.showToast(`'${filename}' is ready in Downloads. Select it in the file dialog.`);
            }
          }
        }
        if (window.SubmissionHUD?.attachResumeToPortal) {
          setTimeout(() => {
            window.SubmissionHUD.attachResumeToPortal(tailoredText, activeProfile);
          }, 300);
        }
      }
    }, true);

    // Observe DOM mutations (for dynamically added multi-step form pages)
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const target=m.target?.nodeType===3?m.target.parentElement:m.target;
        if (target?.closest?.('#sqc-hud-container, #sqc-modal-overlay, .sqc-root, script, style')) continue;
        if (m.addedNodes?.length > 0 || m.removedNodes?.length > 0 || m.type==='characterData') {
          scheduleLiveExtraction();
          break;
        }
      }
    });
    observer.observe(document.body, { childList: true, characterData:true,subtree: true });
  }

  // Quick Apply / Easy Apply Heuristic Detector
  function isQuickApplyTrigger(el) {
    if (!el) return false;
    if (el.closest('#sqc-hud-container, #sqc-modal-overlay')) return false;

    const text = (el.innerText || el.textContent || el.value || '').trim().toLowerCase();
    if (
      text.includes('quick apply') ||
      text.includes('easy apply') ||
      text.includes('apply with 1-click') ||
      text.includes('1-click apply') ||
      text.includes('one-click apply') ||
      text.includes('apply on ziprecruiter') ||
      text.includes('apply with indeed') ||
      text.includes('apply with linkedin')
    ) {
      return true;
    }

    const testId = (el.getAttribute('data-testid') || el.getAttribute('data-qa') || el.getAttribute('data-automation-id') || el.getAttribute('class') || '').toLowerCase();
    if (testId.includes('quick-apply') || testId.includes('easy-apply') || testId.includes('one-click-apply')) {
      return true;
    }

    const parent = el.closest('button, [role="button"], a');
    if (parent && parent !== el) {
      return isQuickApplyTrigger(parent);
    }

    return false;
  }

  function submissionIntent(target, form = null, submitEvent = false) {
    return window.SQCSubmitIntent.inspect(target, { form, submitEvent,
      intermediate: Boolean(JobFormExtractor.detectIntermediateWizardStep?.()?.isIntermediate) });
  }

  // 2. SYNCHRONOUS CAPTURE-PHASE SUBMIT & QUICK APPLY INTERCEPTION
  let quickApplyWatcherTimer = null;
  let quickApplyPending = false;
  let loggedSubmissionUrl = null;
  let submitInterceptionBound = false;

  function bindSubmitInterception() {
    if (submitInterceptionBound) return;
    submitInterceptionBound = true;
    let pendingStepForm=null,pendingStepUntil=0;
    const companyGate=window.SQCCompanySubmissionGate.create({
      fingerprint:()=>JSON.stringify([window.location.href,activeProfile?.id,currentSettings?.verifiedContext?.jobId]),
      check:()=>new Promise((resolve,reject)=>chrome.runtime.sendMessage({type:'CHECK_COMPANY_APPLICATION'},res=>{
        if(chrome.runtime.lastError)reject(new Error('ApplyFlow eligibility verification is unavailable. Retry before submitting.'));
        else resolve(res);
      })),
      blocked:message=>SubmissionHUD.showToast('Application blocked: '+message)
    });

    function captureIntermediateTransition(){
      if(!hasVerifiedContext())return;
      capturePreTransitionSnapshot();
      capturePageScreenshot('STEP_TRANSITION', `${detectCurrentStepLabel()} (Completed)`);
    }
    // Detect if current page is a login / account activation / password reset page
    // These pages have submit buttons but are NOT job application submissions
    function isLoginOrActivationPage() {
      const url = window.location.href.toLowerCase();
      const path = window.location.pathname.toLowerCase();
      const title = (document.title || '').toLowerCase();
      const h1 = (document.querySelector('h1, h2')?.innerText || '').toLowerCase();

      // URL signals
      if (/\/(login|sign.?in|signin|activate|activation|account.?setup|set.?password|reset.?password|forgot.?password|create.?account|register|otp|verify|verification|auth|authenticate)(\?|\/|$)/i.test(url)) return true;
      // Page heading signals
      if (/^(sign in|candidate login|login|log in|account activation|activate your account|set your password|reset password|create account|create your account|verify email|email verification)/i.test(h1)) return true;
      // Title signals
      if (/candidate login|sign in|account activation|activate account|reset password/i.test(title)) return true;
      // Only email + password fields present (no name, no resume, no screening questions)
      const inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"])')).filter(i => !i.closest('#sqc-hud-container'));
      const hasPassword = inputs.some(i => i.type === 'password');
      const hasName = inputs.some(i => /name|first|last/i.test(i.name + i.id + i.placeholder));
      const hasResume = !!document.querySelector('input[type="file"]');
      if (hasPassword && !hasName && !hasResume && inputs.length <= 4) return true;

      return false;
    }

    // A. Intercept Clicks on Submit & Quick Apply Buttons
    window.addEventListener('click', (event) => {
      if (isSubmittingProgrammatically) return;

      // NEVER log submission on login / account activation / password reset pages
      if (isLoginOrActivationPage()) return;

      const target = event.target;
      if (!target) return;
      const intent = submissionIntent(target);
      if (intent === 'ignore') return;
      if(intent==='step'){
        const action=target.closest?.('button, input, a, [role="button"]');
        pendingStepForm=action?.form||action?.closest('form')||null;
        pendingStepUntil=Date.now()+1000;
        // Intermediate steps are portal navigation. Whole-application errors
        // and a refreshing lease must not cancel the employer's native event.
        captureIntermediateTransition();
        return;
      }
      pendingStepForm=null;
      const quickApply = isQuickApplyTrigger(target.closest?.('button, a, input[type="button"], input[type="submit"], [role="button"]'));
      // Entry links and form-opening controls must not run submission validation or watchers.
      if (!quickApply && intent !== 'final') return;

      if (!hasVerifiedContext()) {
        if (quickApply || intent === 'final') {
          event.preventDefault(); event.stopImmediatePropagation();
          requireVerifiedContext();
        }
        return;
      }


      const checkedAction=target.closest?.('button, input[type="submit"], input[type="button"], a, [role="button"]')||target;
      if(!companyGate.intercept(event,{action:checkedAction,form:checkedAction.form||checkedAction.closest?.('form'),kind:'click',replay:()=>checkedAction.click()}))return;

      // Handle Quick Apply / 1-Click Apply initiation
      if (quickApply) {
        console.log("[Submission Checker] Quick Apply button clicked. Validating candidate context...");
        runExtractionAndValidation();

        const isAuditMode = currentSettings?.interceptionMode === 'audit';
        const fatalContextErr = (currentValidation?.errors || []).find(e => 
          e.rule === 'ACCOUNT_MISMATCH' || e.rule === 'CONTEXT_PROFILE_MISMATCH'
        );

        if (fatalContextErr && !isAuditMode) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();

          console.warn("[Submission Checker] 1-Click Apply BLOCKED:", fatalContextErr.message);
          SubmissionHUD.showToast(`⛔ 1-Click Apply Blocked: ${fatalContextErr.message}`);
          SubmissionHUD.showBlockingModal(currentValidation, () => {
            // Overridden by applier
            void companyGate.run(()=>{startQuickApplyVerificationWatcher();triggerNativeSubmit(target);});
          });
          return;
        }

        startQuickApplyVerificationWatcher();
        // Allow native event to proceed to open the dialog or trigger the platform's action
        return;
      }

      if (intent !== 'final') return;

      const submitBtn = target.closest('button, input[type="submit"], [role="button"]') || target;

      // Synchronously extract and validate
      runExtractionAndValidation();

      // Safeguard: Never log a submission if there are 0 form fields detected on the page
      const hasFormContext = (currentExtractedData?.total_fields_count || 0) > 0 || !!currentExtractedData?.email_entered || !!currentExtractedData?.candidate_name || !!currentExtractedData?.resume_uploaded;
      if (!hasFormContext) return;

      const isAuditMode = currentSettings?.interceptionMode === 'audit';

      // --- FATAL VALIDATION FAILURE IN ACTIVE GATEKEEPER MODE ---
      if (!currentValidation.isValid && !isAuditMode) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        console.warn("[Submission Checker] SUBMISSION INTERCEPTED & BLOCKED:", currentValidation.errors);

        SubmissionHUD.showBlockingModal(currentValidation, async () => {
          await companyGate.run(async()=>{await logPayloadToBackend("OVERRIDDEN_FAILED",currentValidation);triggerNativeSubmit(submitBtn);});
        });

        return;
      }

      // --- VALID FINAL SUBMISSION OR AUDIT MODE ---
      // Allow native submit to go through to portal, indicate submitting state on HUD,
      // and monitor for portal's actual confirmation page. DO NOT prematurely log to Apply-Flow!
      SubmissionHUD.setQuickApplyStatus('submitting', '⏳ Submitting application to portal...');
      startQuickApplyVerificationWatcher();
    }, true);

    // B. Intercept Form Submit Events (e.g. Enter key inside input)
    document.addEventListener('submit', (event) => {
      if (isSubmittingProgrammatically) return;
      if (event.target && event.target.closest && event.target.closest('#sqc-hud-container, #sqc-modal-overlay')) return;

      // NEVER log submission on login / account activation / password reset pages
      if (isLoginOrActivationPage()) return;
      const followsStep=!event.submitter&&event.target===pendingStepForm&&Date.now()<=pendingStepUntil;
      const intent = followsStep?'step':submissionIntent(event.submitter || event.target, event.target, true);
      if(intent==='step'){
        if(event.target!==pendingStepForm||Date.now()>pendingStepUntil)captureIntermediateTransition();
        pendingStepForm=null;
        return;
      }
      pendingStepForm=null;
      if (intent !== 'final') return;
      if (!hasVerifiedContext()) {
        event.preventDefault(); event.stopImmediatePropagation();
        requireVerifiedContext();
        return;
      }


      const checkedForm=event.target,checkedSubmitter=event.submitter;
      if(!companyGate.intercept(event,{action:checkedSubmitter,form:checkedForm,kind:'submit',replay:()=>checkedForm.requestSubmit(checkedSubmitter||undefined)}))return;

      runExtractionAndValidation();

      // Safeguard: Never log a submission if there are 0 form fields detected on the page
      const hasFormContext = (currentExtractedData?.total_fields_count || 0) > 0 || !!currentExtractedData?.email_entered || !!currentExtractedData?.candidate_name || !!currentExtractedData?.resume_uploaded;
      if (!hasFormContext) return;

      const isAuditMode = currentSettings?.interceptionMode === 'audit';

      if (!currentValidation.isValid && !isAuditMode) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        SubmissionHUD.showBlockingModal(currentValidation, async () => {
          await companyGate.run(async()=>{
            await logPayloadToBackend("OVERRIDDEN_FAILED",currentValidation);
            isSubmittingProgrammatically=true;
            try{event.target.submit();}finally{setTimeout(()=>{isSubmittingProgrammatically=false;},500);}
          });
        });

        return;
      }

      // For final form submit, allow native submit and start verification watcher
      SubmissionHUD.setQuickApplyStatus('submitting', '⏳ Submitting application to portal...');
      startQuickApplyVerificationWatcher();
    }, true);
  }

  // Active Quick Apply Verification Watcher (Polls for actual submitted confirmation state)
  function startQuickApplyVerificationWatcher() {
    if (quickApplyWatcherTimer) clearInterval(quickApplyWatcherTimer);
    quickApplyPending = true;
    SubmissionHUD.setQuickApplyStatus('pending', '⏳ Quick Apply initiated. Monitoring submission confirmation...');

    let attempts = 0;
    const maxAttempts = 120; // 60 seconds (every 500ms)

    quickApplyWatcherTimer = setInterval(() => {
      attempts++;
      runExtractionAndValidation();

      // Check if submission success or already applied is verified
      const successState = JobFormExtractor.detectSubmissionSuccess();
      const alreadyAppliedState = JobFormExtractor.detectAlreadyApplied();

      if (successState.is_success || alreadyAppliedState.is_already_applied) {
        clearInterval(quickApplyWatcherTimer);
        quickApplyPending = false;

        // runExtractionAndValidation owns outcome delivery; it waits for the backend acknowledgement.
        return;
      }

      if (attempts >= maxAttempts) {
        clearInterval(quickApplyWatcherTimer);
        quickApplyPending = false;
        SubmissionHUD.setQuickApplyStatus('idle');
      }
    }, 500);
  }

  // Outbound Redirect & External Apply Link Parameter Preservation
  function isExternalApplyLink(el) {
    if (!el) return false;
    const link = el.closest('a') || (el.tagName === 'A' ? el : null);
    const text = (el.innerText || el.textContent || '').trim().toLowerCase();

    if (
      text.includes('apply on company site') ||
      text.includes('apply externally') ||
      text.includes('employer website') ||
      text.includes('company site') ||
      text.includes('apply on website')
    ) {
      return true;
    }

    if (link && link.href && !link.href.startsWith('javascript:')) {
      try {
        const linkHost = new URL(link.href, window.location.href).hostname;
        if (linkHost && linkHost !== window.location.hostname && /apply|jobs|career|posting|req/i.test(link.href + ' ' + text)) {
          return true;
        }
      } catch (_) {}
    }
    return false;
  }

  function bindOutboundRedirectTracking() {
    // Capture full job & form snapshot before unload/pagehide during multi-page navigations
    window.addEventListener('beforeunload', () => {
      capturePreTransitionSnapshot();
    });
    window.addEventListener('pagehide', () => {
      capturePreTransitionSnapshot();
    });

    window.addEventListener('click', (event) => {
      const target = event.target;
      if (!target || (target.closest && target.closest('#sqc-hud-container, #sqc-modal-overlay'))) return;

      const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
      const effectiveJobId = applyFlowParams.jobId || sessionStorage.getItem('applyflow_job_id') || window.__SQC_PERSISTED_AF_SESSION?.jobId || "";
      const effectiveProfileId = applyFlowParams.profileId || sessionStorage.getItem('applyflow_profile_id') || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || "";
      const effectiveProfileName = applyFlowParams.profileName || sessionStorage.getItem('applyflow_profile_name') || window.__SQC_PERSISTED_AF_SESSION?.profileName || activeProfile?.fullName || "";
      const effectiveApplierId = applyFlowParams.applierId || sessionStorage.getItem('applyflow_applier_id') || window.__SQC_PERSISTED_AF_SESSION?.applierId || currentSettings?.applierId || "";

      // 1. Multi-Step ATS Wizard & Apply Initiation Buttons (Apply, Apply Now, Next, Continue, Save & Continue, Review, Submit)
      const btn = target.closest('button, input[type="button"], input[type="submit"], a, [role="button"]');
      if (btn) {
        const text = (btn.innerText || btn.textContent || btn.value || '').trim();
        if (/^(apply|apply now|apply for this job|apply for job|apply manually|autofill with resume|use my last application|start application|start apply|apply on company site|apply externally|next|next step|continue|save & continue|save and continue|proceed|review|review and submit|submit|submit application|send application|finish|complete application)$/i.test(text) ||
            /\b(apply|next|continue|proceed|submit)\b/i.test(btn.getAttribute('data-automation-id') || btn.id || '')) {
          // Force instantaneous snapshot save to sessionStorage & background tab session BEFORE the page/DOM changes state
          capturePreTransitionSnapshot();
          // Also capture screenshot of the current wizard step before transitioning
          if (/^(next|next step|continue|save & continue|save and continue|proceed|review|review and submit)$/i.test(text) ||
              /\b(next|continue|proceed)\b/i.test(btn.getAttribute('data-automation-id') || btn.id || '')) {
            capturePageScreenshot('STEP_TRANSITION', `${detectCurrentStepLabel()} (Completed)`);
          }
        }
      }

      // 2. Anchor Links
      const link = target.closest('a') || (target.tagName === 'A' ? target : null);
      if (!link || !link.href || link.href.startsWith('javascript:')) return;

      if (effectiveJobId || effectiveProfileId || currentExtractedData?.req_id || currentExtractedData?.job_title) {
        // 1. Persist full snapshot to Background Storage so new tabs / redirects have it
        capturePreTransitionSnapshot();

        // Employer links belong to the employer router. Tracking continuity is
        // carried by the worker's per-tab launch claims and opener inheritance;
        // rewriting fragments can replace an ATS route or dismiss its embed.

      }
    }, true);
  }

  function triggerNativeSubmit(buttonEl) {
    isSubmittingProgrammatically = true;
    try {
      buttonEl.click();
    } finally {
      setTimeout(() => { isSubmittingProgrammatically = false; }, 500);
    }
  }

  async function getApplyFlowServerUrl() {
    const params = JobFormExtractor.extractApplyFlowParams();
    if (params.apiUrl) return params.apiUrl;
    const sessionUrl = sessionStorage.getItem('applyflow_api_url');
    if (sessionUrl) return sessionUrl;
    return new Promise((resolve) => {
      try {
        chrome.storage?.local?.get(["applyflow_api_url", "manual_api_url", "settings"], (res) => {
          const stored = res?.applyflow_api_url || res?.manual_api_url || res?.settings?.backendWebhookUrl;
          if (stored) {
            try {
              const u = new URL(stored);
              resolve(u.origin);
              return;
            } catch (_) {
              resolve(stored);
              return;
            }
          }
          resolve("http://localhost:5000");
        });
      } catch (_) {
        resolve("http://localhost:5000");
      }
    });
  }

  async function logPayloadToBackend(status, val, isManualConfirm = false, eventId) {
    if (!requireVerifiedContext()) return { success: false, reason: 'UNVERIFIED_CONTEXT' };
    const eventContext = contextStamp();
    const deliveryJobKey=submissionKey();
    const serverUrl = await getApplyFlowServerUrl();
    const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
    const effectiveJobId = sessionStorage.getItem('applyflow_job_id') || applyFlowParams.jobId || window.__SQC_PERSISTED_AF_SESSION?.jobId || currentExtractedData?.portal_job_id || currentExtractedData?.req_id || "";
    const effectiveProfileId = sessionStorage.getItem('applyflow_profile_id') || applyFlowParams.profileId || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || "";
    const effectiveApplierId = sessionStorage.getItem('applyflow_applier_id') || applyFlowParams.applierId || window.__SQC_PERSISTED_AF_SESSION?.applierId || currentSettings?.applierId || "Applier";
    const effectiveProfileName = sessionStorage.getItem('applyflow_profile_name') || applyFlowParams.profileName || window.__SQC_PERSISTED_AF_SESSION?.profileName || activeProfile?.fullName || "Candidate";
    const effectiveApplierName = sessionStorage.getItem('applyflow_applier_name') || applyFlowParams.applierName || window.__SQC_PERSISTED_AF_SESSION?.applierName || currentSettings?.applierName || "";

    const isAlreadyApplied = Boolean(currentExtractedData?.is_already_applied && currentExtractedData?.already_applied_message);
    const isSubmissionSuccess = Boolean(currentExtractedData?.is_submission_success && currentExtractedData?.submission_success_message);
    if (isManualConfirm || (!isAlreadyApplied && !isSubmissionSuccess)) return {success:false,reason:'PORTAL_CONFIRMATION_REQUIRED'};
    const observedUrl=window.location.href;
    const proofStillVisible=()=>window.location.href===observedUrl && !JobFormExtractor.detectIntermediateWizardStep?.()?.isIntermediate && (isAlreadyApplied ? JobFormExtractor.detectAlreadyApplied?.().is_already_applied : JobFormExtractor.detectSubmissionSuccess?.().is_success);
    if(!proofStillVisible())return {success:false,reason:'PORTAL_CONFIRMATION_REQUIRED'};
    const jobStatus = isAlreadyApplied ? "ALREADY_APPLIED" : (isSubmissionSuccess ? "SUBMITTED" : "REJECTED");
    const validationStatus = isAlreadyApplied ? "ALREADY_APPLIED" : ((val?.isValid || isSubmissionSuccess) ? "PASSED" : (status.includes("OVERRIDDEN") ? "OVERRIDDEN_FAILED" : (status.includes("FLAGGED") ? "WARNING" : "FAILED")));

    // Safeguard 0: Intermediate wizard steps (e.g. Step 3 of 8) must NEVER be automatically logged as SUBMITTED / PASSED!
    if (!isManualConfirm && !isAlreadyApplied && JobFormExtractor.detectIntermediateWizardStep?.()?.isIntermediate) {
      console.warn("[Submission Checker] Suppressing premature submission log: candidate is currently on an intermediate wizard step.");
      return { success: false, reason: "INTERMEDIATE_STEP" };
    }

    // Safeguard: Do not log automatic form submission if 0 fields are filled and not manually confirmed, already applied, or confirmed successful
    const hasMeaningfulInputs = (currentExtractedData?.total_fields_count || 0) > 0 &&
      (Boolean(currentExtractedData?.email_entered) || Boolean(currentExtractedData?.candidate_name) || Boolean(currentExtractedData?.resume_uploaded));
    
    if (!isManualConfirm && !isAlreadyApplied && !isSubmissionSuccess && !hasMeaningfulInputs) {
      console.warn("[Submission Checker] Suppressing premature submission log: form has 0 filled inputs and was not manually confirmed.");
      return { success: false, reason: "NO_FORM_INPUTS_DETECTED" };
    }

    // Immediately show "Submitting..." state on the floating pill while dispatching
    SubmissionHUD.setQuickApplyStatus('submitting', '⏳ Submitting application to Apply-Flow...');

    // Automatically capture a final submission screenshot right before dispatching payload
    let finalCapture=null;
    try {
      finalCapture=await capturePageScreenshot('FINAL_SUBMIT', `${detectCurrentStepLabel()} — Final Submission`);
    } catch (_) {}

    // Ensure we have at least one valid visual screenshot proof
    if (!Array.isArray(sessionScreenshots) || sessionScreenshots.length === 0) {
      try {
        const fallbackShot = renderFallbackFormCanvasSnapshot(`${detectCurrentStepLabel()} — Final Submission`, 'FINAL_SUBMIT');
        if (fallbackShot) {
          sessionScreenshots.push({
            id: `shot_final_${Date.now()}`,
            step_label: `${detectCurrentStepLabel()} — Final Submission`,
            trigger: 'FINAL_SUBMIT',
            page_url: window.location.href,
            captured_at: new Date().toISOString(),
            data_url: fallbackShot,
            image_url: fallbackShot,
            url: fallbackShot,
            base64: fallbackShot,
            image: fallbackShot,
            screenshot: fallbackShot
          });
        }
      } catch (_) {}
    }

    // Format all session screenshots with unique IDs, labels, and all dataUrl aliases for ApplyFlow
    const formattedScreenshots = (sessionScreenshots || []).map((shot, idx) => {
      const img = shot.data_url || shot.dataUrl || shot.image_url || shot.imageUrl || shot.url || shot.base64 || shot.image || shot.screenshot || "";
      const shotId = shot.id || `shot_${idx + 1}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const stepLabel = shot.step_label || shot.stepLabel || `Step ${idx + 1}`;
      const capturedAt = shot.captured_at || shot.capturedAt || new Date().toISOString();
      return {
        ...shot,
        id: shotId,
        step_label: stepLabel,
        trigger: shot.trigger || "AUTO",
        page_url: shot.page_url || window.location.href,
        answered_count: shot.answered_count !== undefined ? Number(shot.answered_count) : 0,
        total_fields_count: shot.total_fields_count !== undefined ? Number(shot.total_fields_count) : (currentExtractedData?.total_fields_count || 0),
        captured_at: capturedAt,
        data_url: img,
        image_url: img,
        url: img,
        base64: img,
        image: img,
        screenshot: img
      };
    }).filter(s => Boolean(s.data_url));

    const finalShotImg = (formattedScreenshots.find(shot=>shot.id===finalCapture?.id)||formattedScreenshots[formattedScreenshots.length - 1] || formattedScreenshots[0])?.data_url || "";

    if (!proofStillVisible() || JSON.stringify(eventContext) !== JSON.stringify(contextStamp())) {
      return { success: false, reason: 'CONTEXT_CHANGED' };
    }
    const payload = {
      ...(eventId?{event_id:eventId}:{}),
      ...eventContext,
      job_id: effectiveJobId,
      profile_id: effectiveProfileId,
      candidate_id: effectiveProfileId,
      applier_id: effectiveApplierId,
      profile_name: effectiveProfileName,
      applier_name: effectiveApplierName,
      serverUrl: serverUrl,
      sqc_api_url: serverUrl,

      // Primary screenshot for single-image ATS consumers / previews
      screenshot: finalShotImg,
      screenshot_url: finalShotImg,

      // Explicit Final Submission Flag
      is_final_submission: true,
      portal_evidence: {type:isAlreadyApplied ? "ALREADY_APPLIED_NOTICE" : "SUCCESS_NOTICE",message:isAlreadyApplied ? currentExtractedData.already_applied_message : currentExtractedData.submission_success_message,url:observedUrl,observedAt:new Date().toISOString(),intermediate:false},
      submission_confirmed_by: isAlreadyApplied ? "AUTO_DETECTED_ALREADY_APPLIED_ON_PORTAL" : "CONFIRMED_ON_PORTAL_SUCCESS_PAGE",

      // Apply-Flow Status: "SUBMITTED" (marks APPLIED), "ALREADY_APPLIED", or "REJECTED"
      job_status: jobStatus,
      validation_status: isAlreadyApplied ? "ALREADY_APPLIED" : validationStatus,

      extracted_data: {
        job_id: effectiveJobId,
        profile_id: effectiveProfileId,
        req_id: currentExtractedData?.req_id || "",
        job_title: currentExtractedData?.job_title || "Application Role",
        company: currentExtractedData?.company || "Employer",
        job_url: currentExtractedData?.job_url || window.location.href,
        email_entered: currentExtractedData?.email_entered || "",
        phone_entered: currentExtractedData?.phone_entered || "",
        candidate_name: currentExtractedData?.candidate_name || "",
        candidate_first_name: currentExtractedData?.candidate_first_name || "",
        candidate_last_name: currentExtractedData?.candidate_last_name || "",
        resume_uploaded: currentExtractedData?.resume_uploaded || "",
        salary_expected: currentExtractedData?.salary_expected || "",
        total_fields_count: currentExtractedData?.total_fields_count || 0,
        required_fields_count: currentExtractedData?.required_fields_count || 0,
        optional_fields_count: currentExtractedData?.optional_fields_count || 0,
        required_unanswered_count: currentExtractedData?.required_unanswered_count || 0,
        is_already_applied: currentExtractedData?.is_already_applied || false,
        already_applied_message: currentExtractedData?.already_applied_message || "",
        screenshots_count: formattedScreenshots.length,
        screenshots: formattedScreenshots,
        all_entries: currentExtractedData?.all_entries || []
      },

      // Captured page screenshots across steps / answered questions / final submit
      screenshots: formattedScreenshots,

      // Custom screening Q&A captured from the form
      screening_answers: currentExtractedData?.screening_answers || {},
      screening_qa: currentExtractedData?.screening_qa || [],
      validation_errors: val?.errors || [],
      validation_warnings: val?.warnings || [],
      submission_notes: isAlreadyApplied ? (currentExtractedData?.already_applied_message || "Portal indicates you have already applied to this position.") : (isSubmissionSuccess ? (currentExtractedData?.submission_success_message || "Verified submission confirmation on portal.") : "Confirmed on the employer portal"),
      timestamp: new Date().toISOString()
    };

    return new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: "LOG_SUBMISSION",
        action: "APPLYFLOW_WEBHOOK",
        serverUrl: serverUrl,
        payload
      }, (res) => {
        const isOk = res?.success===true&&typeof res.recordId==='string'&&Boolean(res.recordId);
        if(submissionKey()!==deliveryJobKey){resolve(res);return;}
        if (isOk && ['SUBMITTED', 'ALREADY_APPLIED'].includes(jobStatus)) {
          currentDuplicateRecord = {
            appliedAt: new Date().toISOString(),
            status: jobStatus === 'ALREADY_APPLIED' ? 'ALREADY_APPLIED' : 'SUBMITTED',
            profile_id:currentSettings.verifiedContext?.profileId,job_id:currentSettings.verifiedContext?.jobId,
            remoteStatus:res.applyFlowStatus||null,deliveryAcknowledged:true,recordId:res.recordId,
            profile_assigned: effectiveProfileName,
            applier_id: effectiveApplierId,
            message: `Application submitted & confirmed in Apply-Flow.`
          };
          try {
            const rawB = sessionStorage.getItem('applyflow_bound_session');
            if (rawB) {
              const b = JSON.parse(rawB);
              b.status = currentDuplicateRecord.status;
              b.appliedAt = currentDuplicateRecord.appliedAt;
              sessionStorage.setItem('applyflow_bound_session', JSON.stringify(b));
            }
          } catch (_) {}

          SubmissionHUD.setQuickApplyStatus('submitted', '🎉 Submitted successfully to Apply-Flow!');
          restrictPortalInteractions(true, currentDuplicateRecord);
        } else if (!isOk) {
          SubmissionHUD.setQuickApplyStatus('sync_failed', 'ApplyFlow did not acknowledge the application event.');
          SubmissionHUD.showToast(`⚠️ Apply-Flow did not confirm submission: ${res?.error || 'Server error'}`);
        }
        resolve(res);
      });
    });
  }

  async function confirmAndLogSubmissionManually() {
    SubmissionHUD.showToast('Submit on the employer portal. Completion is recorded only after a portal success notice and ApplyFlow acknowledgement.');
    return {success:false,reason:'PORTAL_CONFIRMATION_REQUIRED'};
  }
  async function markAsAlreadyAppliedManually() {
    return {success:false,reason:'PORTAL_CONFIRMATION_REQUIRED'};
  }

  async function markAsPortalFailedManually(reasonKey = 'PORTAL_ACCESS_FAILED', failCount = 1) {
    if (!requireVerifiedContext()) return { success: false };
    const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
    const effectiveJobId = sessionStorage.getItem('applyflow_job_id') || applyFlowParams.jobId || window.__SQC_PERSISTED_AF_SESSION?.jobId || currentExtractedData?.req_id || "";
    const effectiveProfileId = sessionStorage.getItem('applyflow_profile_id') || applyFlowParams.profileId || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || "";
    const effectiveApplierId = sessionStorage.getItem('applyflow_applier_id') || applyFlowParams.applierId || window.__SQC_PERSISTED_AF_SESSION?.applierId || currentSettings?.applierId || "Applier";
    const effectiveProfileName = applyFlowParams.profileName || window.__SQC_PERSISTED_AF_SESSION?.profileName || activeProfile?.fullName || "Candidate";

    const reasonLabels = {
      'PORTAL_ACCESS_FAILED': 'Portal login failed — could not access the application form',
      'LOGIN_FAILED': 'Portal login failed after multiple attempts',
      'CAPTCHA_BLOCKED': 'CAPTCHA verification failed — human intervention required',
      'ACCOUNT_LOCKED': 'Candidate portal account may be locked',
      'PORTAL_DOWN': 'Employer portal appears to be down or unreachable',
      'ACTIVATION_REQUIRED': 'Portal account activation required before application can proceed',
    };
    const humanReason = reasonLabels[reasonKey] || `Portal access failure: ${reasonKey}`;

    const payload = {
      ...contextStamp(),
      job_id: effectiveJobId,
      profile_id: effectiveProfileId,
      applier_id: effectiveApplierId,
      profile_name: effectiveProfileName,
      candidate_id: effectiveProfileId,

      // Status for ApplyFlow to handle
      job_status: "PORTAL_ACCESS_FAILED",
      validation_status: "PORTAL_ACCESS_FAILED",
      block_reason: reasonKey,
      failure_count: failCount,
      is_final_submission: false,
      submission_confirmed_by: "MANUAL_HUD_FLAG",

      submission_notes: `${humanReason}. Attempted ${failCount} time(s). Manual intervention or re-attempt required.`,

      extracted_data: {
        job_id: effectiveJobId,
        profile_id: effectiveProfileId,
        req_id: currentExtractedData?.req_id || "",
        job_title: currentExtractedData?.job_title || "Application Role",
        company: currentExtractedData?.company || "Employer",
        job_url: currentExtractedData?.job_url || window.location.href,
        email_entered: currentExtractedData?.email_entered || activeProfile?.primaryEmail || "",
        candidate_name: currentExtractedData?.candidate_name || activeProfile?.fullName || "",
        resume_uploaded: "",
        total_fields_count: 0,
      },

      validation_errors: [],
      validation_warnings: [`Portal access failed after ${failCount} attempt(s). Job requires manual re-attempt or alternate portal login.`],
      timestamp: new Date().toISOString()
    };

    return new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: "LOG_SUBMISSION",
        payload
      }, (res) => {
        if (!res?.success) { SubmissionHUD.showToast(res?.error || 'ApplyFlow did not acknowledge the failure report.'); resolve(res); return; }
        SubmissionHUD.showToast(`🔴 Portal access failure logged to Apply-Flow (${failCount} attempt${failCount > 1 ? 's' : ''}).`);
        resolve(res);
      });
    });
  }

  async function reportBlockedStatus(reasonKey, customMessage) {
    if (!requireVerifiedContext()) return { success: false };
    runExtractionAndValidation();
    const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
    const effectiveJobId = applyFlowParams.jobId || sessionStorage.getItem('applyflow_job_id') || window.__SQC_PERSISTED_AF_SESSION?.jobId || "";
    const effectiveProfileId = applyFlowParams.profileId || sessionStorage.getItem('applyflow_profile_id') || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || "";
    const effectiveApplierId = applyFlowParams.applierId || sessionStorage.getItem('applyflow_applier_id') || window.__SQC_PERSISTED_AF_SESSION?.applierId || currentSettings?.applierId || "Applier";
    const effectiveProfileName = applyFlowParams.profileName || sessionStorage.getItem('applyflow_profile_name') || window.__SQC_PERSISTED_AF_SESSION?.profileName || activeProfile?.fullName || "Candidate";

    const payload = {
      ...contextStamp(),
      job_id: effectiveJobId,
      profile_id: effectiveProfileId,
      applier_id: effectiveApplierId,
      profile_name: effectiveProfileName,
      candidate_id: effectiveProfileId,
      job_status: "BLOCKED",
      validation_status: "BLOCKED",
      block_reason: reasonKey,
      submission_notes: customMessage || `Application blocked: ${reasonKey}`,
      extracted_data: {
        job_id: effectiveJobId,
        profile_id: effectiveProfileId,
        req_id: currentExtractedData?.req_id || "",
        job_title: currentExtractedData?.job_title || "Application Role",
        company: currentExtractedData?.company || "Employer",
        job_url: currentExtractedData?.job_url || window.location.href,
      },
      timestamp: new Date().toISOString()
    };

    chrome.runtime.sendMessage({
      type: "LOG_SUBMISSION",
      payload
    }, res => {
      SubmissionHUD.showToast(res?.success ? 'Application issue acknowledged by ApplyFlow.' : (res?.error || 'ApplyFlow did not acknowledge the report.'));
    });
  }

  async function rejectJobManually(reasonKey = 'UNMET_REQUIREMENT_GITHUB', customNotes = '') {
    if (!requireVerifiedContext()) return { success: false };
    runExtractionAndValidation();
    const applyFlowParams = JobFormExtractor.extractApplyFlowParams();
    const effectiveJobId = sessionStorage.getItem('applyflow_job_id') || applyFlowParams.jobId || window.__SQC_PERSISTED_AF_SESSION?.jobId || currentExtractedData?.req_id || "";
    const effectiveProfileId = sessionStorage.getItem('applyflow_profile_id') || applyFlowParams.profileId || window.__SQC_PERSISTED_AF_SESSION?.profileId || activeProfile?.id || "";
    const effectiveApplierId = sessionStorage.getItem('applyflow_applier_id') || applyFlowParams.applierId || window.__SQC_PERSISTED_AF_SESSION?.applierId || currentSettings?.applierId || "Applier";
    const effectiveProfileName = applyFlowParams.profileName || window.__SQC_PERSISTED_AF_SESSION?.profileName || activeProfile?.fullName || "Candidate";

    const reasonDescriptions = {
      'UNMET_REQUIREMENT_GITHUB': 'Job strictly requires a GitHub Profile URL, but candidate has no GitHub profile configured.',
      'STRICT_REQUIREMENT_UNMET': 'Job requires strict qualifications or credentials not held by candidate.',
      'PORTAL_INELIGIBLE': 'Candidate does not meet strict eligibility criteria for this portal requisition.'
    };
    const defaultNotes = reasonDescriptions[reasonKey] || `Job application rejected due to unmet requirement: ${reasonKey}`;

    const payload = {
      ...contextStamp(),
      job_id: effectiveJobId,
      profile_id: effectiveProfileId,
      applier_id: effectiveApplierId,
      profile_name: effectiveProfileName,
      candidate_id: effectiveProfileId,
      job_status: "REJECTED",
      validation_status: "INELIGIBLE_REQUIREMENT",
      block_reason: reasonKey,
      is_final_submission: false,
      submission_confirmed_by: "MANUAL_HUD_REJECT",
      submission_notes: customNotes || defaultNotes,
      extracted_data: {
        job_id: effectiveJobId,
        profile_id: effectiveProfileId,
        req_id: currentExtractedData?.req_id || "",
        job_title: currentExtractedData?.job_title || "Application Role",
        company: currentExtractedData?.company || "Employer",
        job_url: currentExtractedData?.job_url || window.location.href,
        email_entered: currentExtractedData?.email_entered || activeProfile?.primaryEmail || "",
        candidate_name: currentExtractedData?.candidate_name || activeProfile?.fullName || "",
        resume_uploaded: "",
        total_fields_count: currentExtractedData?.total_fields_count || 0
      },
      validation_errors: currentValidation.errors,
      validation_warnings: currentValidation.warnings,
      timestamp: new Date().toISOString()
    };

    return new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: "LOG_SUBMISSION",
        payload
      }, (res) => {
        if (!res?.success) { SubmissionHUD.showToast(res?.error || 'ApplyFlow did not acknowledge the rejection.'); resolve(res); return; }
        SubmissionHUD.updateState(allProfiles, activeProfile, currentSettings, { status: "REJECTED", message: "Job marked as Ineligible / Rejected in Apply-Flow." });
        SubmissionHUD.showToast(`🚫 Job rejected in Apply-Flow: ${reasonKey}`);
        resolve(res);
      });
    });
  }

  function sidebarState() {
    const c=currentSettings?.verifiedContext;
    const groups=window.SQCFormState?.attachments(document)||[],resumeGroups=groups.filter(group=>/resume|curriculum|\bcv\b/i.test(group.question)&&!/cover/i.test(group.question));
    const portalResume=resumeGroups.find(group=>group.filename)||resumeGroups[0];
    if(hasVerifiedContext()&&portalResume&&currentExtractedData&&currentExtractedData.resume_uploaded!==portalResume.filename){
      currentExtractedData={...currentExtractedData,resume_uploaded:portalResume.filename,
        all_entries:(currentExtractedData.all_entries||[]).map(entry=>entry.type==='file'&&/resume|curriculum|\bcv\b/i.test(entry.label)&&!/cover/i.test(entry.label)?{...entry,value:portalResume.filename||'No file chosen'}:entry)};
      currentValidation=JobFormValidator.validate(currentExtractedData,activeProfile,currentSettings);
    }
    return {success:true,context:c ? {applicationSessionId:c.applicationSessionId,jobId:c.jobId,profileId:c.profileId}:null,
      portalResume:portalResume?{detected:true,filename:portalResume.filename}:null,
      lifecycle:currentDuplicateRecord?.status || 'IN_PROGRESS',deliveryAcknowledged:currentDuplicateRecord?.deliveryAcknowledged===true,remoteStatus:currentDuplicateRecord?.remoteStatus||null,
      hasFormData:window.SQCLiveProgress?.hasData(currentExtractedData)===true,liveSync:liveSyncState,
      submissionSync:submissionDelivery.read(submissionKey()),
      validation:{isValid:currentValidation?.isValid===true,errors:(currentValidation?.errors||[]).map(e=>({rule:e.rule,message:e.message})),warnings:(currentValidation?.warnings||[]).map(e=>({rule:e.rule,message:e.message}))},
      totalFields:currentExtractedData?.total_fields_count||0,screenshotCount:sessionScreenshots.length,
      screenshots:sessionScreenshots.map(shot=>({id:shot.id,label:shot.step_label||'Application step',url:shot.page_url,capturedAt:shot.captured_at,syncedAt:shot.synced_at||null}))};
  }
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if(sender.id!==chrome.runtime.id || !['SQC_SIDEBAR_READ','SQC_SIDEBAR_ACTION','SQC_SIDEBAR_PREPARE','SQC_SIDEBAR_RESUME_READY'].includes(message.type))return;
    if(message.type==='SQC_SIDEBAR_RESUME_READY'){SubmissionHUD.closeResumeDialogs?.();scheduleLiveExtraction();reply({success:true});return;}
    if(message.type==='SQC_SIDEBAR_PREPARE'){if(hasVerifiedContext()&&!isJobAlreadyApplied()&&currentSettings.autoAutofillOnPageLoad!==false)JobFormExtractor.restoreSavedForm(activeProfile,currentSettings);reply({success:true});return;}
    if(message.type==='SQC_SIDEBAR_READ'){reply(sidebarState());return;}
    const work=async()=>{
      let filledCount,historyResult;
      if(message.action==='retrySubmission'){await submissionDelivery.retry(submissionKey());return sidebarState();}
      if(message.action==='previewScreenshot'){
        if(!hasVerifiedContext())return {success:false,error:'Verify this application before viewing its evidence.'};
        const shot=sessionScreenshots.find(item=>item.id===message.screenshotId);
        if(!shot)return {success:false,error:'This screenshot is no longer in the application session.'};
        return {success:true,screenshot:{id:shot.id,label:shot.step_label,dataUrl:shot.data_url||shot.dataUrl}};
      }
      if(message.action==='refresh')await fetchConfig();
      else if(message.action==='autofill'){if(!requireVerifiedContext())return {success:false,error:'Verify this application first.'};filledCount=(await restoreFormManually())?.count||0;}
      else if(message.action==='history'){if(!requireVerifiedContext()||isJobAlreadyApplied()||portalBlocked())return {success:false,error:'Verify an active application before filling resume history.'};historyResult=await JobFormExtractor.fillResumeHistory(activeProfile,currentSettings);filledCount=historyResult.count;}
      else if(message.action==='screenshot')await capturePageScreenshot('SIDEBAR','Application step');
      else return {success:false,error:'Unsupported sidebar action.'};
      runExtractionAndValidation();return {...sidebarState(),...(filledCount!==undefined?{filledCount}:{}),...(historyResult?{historyResult}:{})};
    };
    work().then(reply).catch(error=>reply({success:false,error:error.message}));return true;
  });

  return {
    init,
    reloadConfig: fetchConfig,
    runLiveCheck: runExtractionAndValidation,
    attachApplyFlowJobId,
    restoreForm: restoreFormManually,
    confirmAndLogSubmission: confirmAndLogSubmissionManually,
    markAsAlreadyApplied: markAsAlreadyAppliedManually,
    markAsPortalFailed: markAsPortalFailedManually,
    rejectJob: rejectJobManually,
    reportBlockedStatus,
    captureScreenshot: capturePageScreenshot,
    deleteScreenshot,
    getScreenshots: () => sessionScreenshots
  };
})();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => window.SubmissionCheckerCore.init());
} else {
  window.SubmissionCheckerCore.init();
}
