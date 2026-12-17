'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gitlab = require('../src/gitlab/client');

const config = { gitlab: { host: 'https://gitlab.example.com', token: 'x' } };

function fakeFetch(responses) {
  const real = globalThis.fetch;
  let call = 0;
  globalThis.fetch = async (url) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/v4/projects') return new globalThis.Response(JSON.stringify([{ id: 7 }]), { status: 200 });
    const body = responses[Math.min(call++, responses.length - 1)];
    return new globalThis.Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return () => { globalThis.fetch = real; };
}

const noWait = { sleep: async () => {}, delayMs: 0 };

test('has_conflicts or detailed_merge_status "conflict" is a conflict; a mergeable MR is not', async () => {
  const restore = fakeFetch([{ has_conflicts: true, detailed_merge_status: 'conflict' }]);
  try {
    assert.equal((await gitlab.getMergeRequestConflict(config, 1, noWait)).state, 'conflict');
  } finally {
    restore();
  }
  const restore2 = fakeFetch([{ has_conflicts: false, detailed_merge_status: 'mergeable' }]);
  try {
    assert.equal((await gitlab.getMergeRequestConflict(config, 1, noWait)).state, 'mergeable');
  } finally {
    restore2();
  }
});

test('GitLab still "checking": it is polled until it answers', async () => {
  const restore = fakeFetch([{ detailed_merge_status: 'checking' }, { detailed_merge_status: 'checking' }, { has_conflicts: true, detailed_merge_status: 'conflict' }]);
  try {
    assert.equal((await gitlab.getMergeRequestConflict(config, 1, noWait)).state, 'conflict');
  } finally {
    restore();
  }
});

test('never answered: unknown, not a conflict; cannot_be_merged alone is not a conflict either', async () => {
  const restore = fakeFetch([{ detailed_merge_status: 'checking' }]);
  try {
    assert.equal((await gitlab.getMergeRequestConflict(config, 1, { ...noWait, attempts: 2 })).state, 'unknown');
  } finally {
    restore();
  }
  const restore2 = fakeFetch([{ merge_status: 'cannot_be_merged', detailed_merge_status: 'draft_status' }]);
  try {
    assert.notEqual((await gitlab.getMergeRequestConflict(config, 1, noWait)).state, 'conflict');
  } finally {
    restore2();
  }
});
