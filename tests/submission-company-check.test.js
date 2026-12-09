'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../content/submission-company-check');

test('deduplicates the click and submit check and reports an ineligible decision', async () => {
  let resolve, calls = 0;
  const warnings = [];
  const observe = create({
    check: () => { calls++; return new Promise(done => { resolve = done; }); },
    fingerprint: () => 'job-a',
    warn: message => warnings.push(message)
  });
  const first = observe();
  await observe();
  assert.equal(calls, 1);
  resolve({success: true, can_apply: false, message: 'Already applied'});
  await first;
  assert.deepEqual(warnings, ['Already applied']);
});

test('drops stale results and reports a failed refresh for the current job', async () => {
  let context = 'job-a', resolve;
  const warnings = [];
  const observe = create({
    check: () => context === 'job-a' ? new Promise(done => { resolve = done; }) : Promise.reject(new Error('offline')),
    fingerprint: () => context,
    warn: message => warnings.push(message)
  });
  const first = observe();
  context = 'job-b';
  await observe();
  resolve({success: true, can_apply: false, message: 'Already applied to job A'});
  await first;
  assert.deepEqual(warnings, ['SQC could not refresh ApplyFlow eligibility for this application.']);
});
