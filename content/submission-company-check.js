/* Refresh ApplyFlow eligibility for feedback while the ATS handles submission. */
(function(root) {
  'use strict';

  function create({check, fingerprint, warn}) {
    const pending = new Set();

    return async function checkCompanyApplication() {
      const context = fingerprint();
      if (pending.has(context)) return;
      pending.add(context);
      try {
        const result = await check();
        if (context === fingerprint() && (result?.success !== true || result?.can_apply !== true)) {
          warn(result?.message || result?.error || 'SQC could not confirm ApplyFlow eligibility for this application.');
        }
      } catch {
        if (context === fingerprint()) {
          warn('SQC could not refresh ApplyFlow eligibility for this application.');
        }
      } finally {
        pending.delete(context);
      }
    };
  }

  const api = {create};
  root.SQCCompanySubmissionCheck = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
