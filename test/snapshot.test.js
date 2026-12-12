'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { simpleGit } = require('simple-git');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { applySnapshot, merge3 } = require('../src/git/snapshot');
const { buildSnapshotSection } = require('../src/gitlab/mr-creator');

const lines = (...rest) => rest.join('\n') + '\n';

// cfg.php: base a..f. The task changes b (c1) and changes it back while adding z at the end (c2): the
// first step conflicts with staging's own change to b, the final state does not. Another task's
// commit (o1) changes d on the same branch and must NOT come along.
function setup({ taskKeepsB = false, withOther = true } = {}) {
  const base = ['a', 'b', 'c', 'd', 'e', 'f'];
  const file = (b, d, z) => lines(...['a', b, 'c', d, 'e', 'f', ...(z ? ['z'] : [])]);
  const fx = createFixture();
  fx.commit('base', { 'cfg.php': lines(...base) });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  const c1 = fx.commit('[PB-1] change b', { 'cfg.php': file('B1', 'd') });
  const o1 = withOther ? fx.commit('[PB-8] other task changes d', { 'cfg.php': file('B1', 'D-other') }) : null;
  const c2 = fx.commit('[PB-1] back to b, add z', { 'cfg.php': file(taskKeepsB ? 'B1' : 'b', withOther ? 'D-other' : 'd', true) });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging changes b', { 'cfg.php': file('Bs', 'd') });
  fx.git('push', '-q', 'origin', 'staging');
  return { fx, c1, o1, c2, file };
}

const apply = (s, extra = {}) => applySnapshot({
  git: simpleGit(s.fx.work), cwd: s.fx.work, sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1',
  selected: [{ hash: s.c1, message: '[PB-1] change b' }, { hash: s.c2, message: '[PB-1] back to b, add z' }], ...extra
});

test('merge3 handles identical, one-sided and line-level changes, and flags real conflicts', () => {
  const cwd = process.cwd();
  assert.deepEqual(merge3(cwd, 'x\n', 'x\n', 'y\n'), { content: 'y\n', conflict: false });
  assert.deepEqual(merge3(cwd, 'y\n', 'x\n', 'x\n'), { content: 'y\n', conflict: false });
  assert.equal(merge3(cwd, lines('a', 'Bs', 'c', 'd'), lines('a', 'b', 'c', 'd'), lines('a', 'b', 'c', 'd', 'z')).content, lines('a', 'Bs', 'c', 'd', 'z'));
  assert.equal(merge3(cwd, lines('a', 'Bs', 'c'), lines('a', 'b', 'c'), lines('a', 'B1', 'c')).conflict, true);
  assert.equal(merge3(cwd, null, 'x\n', 'y\n').conflict, true, 'deleted on one side, modified on the other');
});

test('the final state applies where the first step conflicts, with only the task\'s own hunks', async () => {
  const s = setup();
  try {
    s.fx.branch('release/PB-1-x', 'staging');
    const result = await apply(s);
    assert.equal(result.success, true, result.reason);
    assert.deepEqual(result.files, [{ path: 'cfg.php', action: 'merge' }]);
    // staging's change to b is kept, the task's z is there, the other task's change to d is not
    assert.equal(s.fx.git('show', 'HEAD:cfg.php') + '\n', s.file('Bs', 'd', true));
    assert.equal(s.fx.git('log', '--format=%s', 'staging..HEAD'), "[PB-1] snapshot of the task's final state (1 file(s))");
  } finally {
    s.fx.cleanup();
  }
});

test('files that changed on both sides in the final state need merging: without the AI the snapshot stops, with it they are merged', async () => {
  const s = setup({ taskKeepsB: true });
  try {
    s.fx.branch('release/PB-1-x', 'staging');
    const stopped = await apply(s);
    assert.equal(stopped.success, false);
    assert.deepEqual(stopped.wiring, ['cfg.php']);
    assert.match(stopped.reason, /changed on both sides and need to be merged by hand or by the AI: cfg\.php/);
    s.fx.git('reset', '--hard', 'HEAD');

    const seen = [];
    const merged = await apply(s, {
      resolveFile: async ({ filePath, input }) => {
        seen.push(input);
        const content = lines('a', 'Bs+B1', 'c', 'd', 'e', 'f', 'z');
        fs.writeFileSync(path.join(s.fx.work, filePath), content);
        await simpleGit(s.fx.work).raw(['add', '--', filePath]);
        return { entry: { path: filePath, action: 'write', report: { confidence: 'high' } } };
      }
    });
    assert.equal(merged.success, true, merged.reason);
    assert.equal(merged.aiEntries.length, 1);
    // what the model receives: the release version, the task's own final state, the markers
    assert.equal(seen[0].ours, s.file('Bs', 'd'));
    assert.equal(seen[0].theirs, s.file('B1', 'd', true), 'THEIRS carries only the task hunks (no [PB-8] change to d)');
    assert.match(seen[0].conflicted, /<<<<<<< release/);
    assert.match(seen[0].values.commitSubject, /snapshot strategy/);
    assert.match(seen[0].values.taskClosure, /\[PB-1\] change b/);
  } finally {
    s.fx.cleanup();
  }
});

test('the MR says the snapshot strategy was used', () => {
  assert.equal(buildSnapshotSection(null), '');
  const text = buildSnapshotSection({ files: 4, wiring: ['routes/web.php'] });
  assert.match(text, /### Snapshot strategy/);
  assert.match(text, /final state of 4 file\(s\)/);
  assert.match(text, /shared files merged: `routes\/web\.php`/);
});

test('release: --snapshot applies the final state when the series fails, and says so', () => {
  const s = setup({ withOther: false });
  try {
    s.fx.git('checkout', '-q', 'staging');
    const { code, out } = runRelease(s.fx, ['-b', 'PB-1', '--no-closure', '--snapshot']);
    assert.equal(code, 0, out);
    assert.match(out, /applying its 2 commit\(s\) one by one failed/);
    assert.match(out, /snapshot applied \(1 file\(s\)\)/);
    assert.match(out, /✓ \[PB-1\] release\/PB-1-x — PROCEDE/);
    assert.match(out, /Snapshot strategy used: the final state of 1 file\(s\) was applied instead of the commit series/);
    assert.equal(s.fx.git('show', 'release/PB-1-x:cfg.php') + '\n', s.file('Bs', 'd', true));
  } finally {
    s.fx.cleanup();
  }
});

test('release: a later commit touching the same file makes the offer; "no" (or --no-snapshot) keeps today\'s CONFLICT', () => {
  const s = setup({ withOther: false });
  try {
    s.fx.git('checkout', '-q', 'staging');
    const asked = runRelease(s.fx, ['-b', 'PB-1', '--no-closure'], { useSnapshot: false });
    assert.match(asked.out, /Apply the final state of the files of PB-1 instead of its commit series \(snapshot strategy\)\? -> false/);
    assert.match(asked.out, /⚠ \[PB-1\] release\/PB-1-x — CONFLICT\n/);

    const never = runRelease(s.fx, ['-b', 'PB-1', '--no-closure', '--no-snapshot']);
    assert.doesNotMatch(never.out, /snapshot/i);
    assert.match(never.out, /— CONFLICT\n/);
    assert.deepEqual([...s.fx.localBranches(), ...s.fx.remoteBranches()].filter(b => b.startsWith('release/')), []);
    assert.equal(s.fx.git('status', '--porcelain'), '');
  } finally {
    s.fx.cleanup();
  }
});

test('release: a plain single-commit text conflict is not worth the offer unless --snapshot is given', () => {
  const fx = createFixture();
  try {
    fx.commit('base', { 'cfg.php': lines('a', 'b', 'c') });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-2-x');
    fx.commit('[PB-2] change b', { 'cfg.php': lines('a', 'B2', 'c') });
    fx.push('feature/PB-2-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging changes b', { 'cfg.php': lines('a', 'Bs', 'c') });
    fx.git('push', '-q', 'origin', 'staging');

    const { out } = runRelease(fx, ['-b', 'PB-2', '--no-closure']);
    assert.doesNotMatch(out, /snapshot/i);
    assert.match(out, /— CONFLICT\n/);
  } finally {
    fx.cleanup();
  }
});

test('release: --snapshot with --ai-resolve lets the AI merge the shared file and the release is a Draft-worthy RESOLVED-BY-AI', () => {
  const s = setup({ taskKeepsB: true, withOther: false });
  try {
    s.fx.git('checkout', '-q', 'staging');
    const responses = [
      answers.needsHuman('cfg.php', ['Which b wins?']),
      answers.resolved('cfg.php', lines('a', 'Bs+B1', 'c', 'd', 'e', 'f', 'z'))
    ];
    const { code, out, aiRequests } = runRelease(s.fx, ['-b', 'PB-1', '--no-closure', '--ai-resolve', '--snapshot'], {}, { ai: { responses } });
    assert.equal(code, 0, out);
    assert.match(out, /✎ \[PB-1\] release\/PB-1-x — RESOLVED-BY-AI/);
    assert.match(out, /Snapshot strategy used:.*merged by the AI: cfg\.php/);
    assert.equal(aiRequests.length, 2);
    assert.ok(aiRequests[1].messages[0].content.includes("snapshot strategy"));
    assert.equal(s.fx.git('show', 'release/PB-1-x:cfg.php') + '\n', lines('a', 'Bs+B1', 'c', 'd', 'e', 'f', 'z'));
  } finally {
    s.fx.cleanup();
  }
});

test('release: --snapshot without the AI cannot merge a shared file: CONFLICT, the attempt is discarded', () => {
  const s = setup({ taskKeepsB: true, withOther: false });
  try {
    s.fx.git('checkout', '-q', 'staging');
    const { code, out } = runRelease(s.fx, ['-b', 'PB-1', '--no-closure', '--snapshot']);
    assert.equal(code, 0, out);
    assert.match(out, /Snapshot failed: 1 file\(s\) changed on both sides/);
    assert.match(out, /— CONFLICT\n/);
    assert.match(out, /The snapshot strategy was tried and failed/);
    assert.deepEqual([...s.fx.localBranches(), ...s.fx.remoteBranches()].filter(b => b.startsWith('release/')), []);
    assert.equal(s.fx.git('status', '--porcelain'), '');
  } finally {
    s.fx.cleanup();
  }
});

test('three-way merges use the histogram diff, and a change on each side of the same file still merges', () => {
  const { MERGE_FILE_ARGS, merge3 } = require('../src/git/snapshot');
  assert.ok(MERGE_FILE_ARGS.includes('--diff-algorithm=histogram'));
  const base = 'a\nb\nc\nd\ne\n';
  assert.deepEqual(merge3(process.cwd(), 'a\nb\nc\nd\nE\n', base, 'A\nb\nc\nd\ne\n'), { content: 'A\nb\nc\nd\nE\n', conflict: false });
  assert.equal(merge3(process.cwd(), 'a\nX\nc\nd\ne\n', base, 'a\nY\nc\nd\ne\n').conflict, true);
});
