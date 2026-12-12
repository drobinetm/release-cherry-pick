'use strict';

// The columns the release uses but the base lacks: the migrations of the source branch that create them are reported (never taken).

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { findMigrationsFor } = require('../src/git/schema-check');

test('the migrations of the source branch that create a missing column are reported, and the ones already on the base are not', async () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('base migration', { 'database/migrations/2026_01_01_000000_create_reminders_table.php': "<?php\n$table->string('entity');\n" });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('add the morph columns', { 'database/migrations/2026_06_23_000000_add_morph_to_reminders_table.php': "<?php\n$table->morphs('procedure');\n" });
    fx.commit('add a flag', { 'database/migrations/2026_06_24_000000_add_flag.php': "<?php\n$table->boolean('flag');\n" });
    fx.push('feature/PB-1-x');
    const found = await findMigrationsFor({
      git: simpleGit(fx.work), sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging',
      columns: [{ column: 'procedure_type' }, { column: 'procedure_id' }, { column: 'flag' }, { column: 'entity' }, { column: 'ghost' }]
    });
    const by = Object.fromEntries(found.map(item => [item.column, item.migrations]));
    assert.deepEqual(by.procedure_type, ['database/migrations/2026_06_23_000000_add_morph_to_reminders_table.php']);
    assert.deepEqual(by.procedure_id, ['database/migrations/2026_06_23_000000_add_morph_to_reminders_table.php']);
    assert.deepEqual(by.flag, ['database/migrations/2026_06_24_000000_add_flag.php']);
    assert.deepEqual(by.entity, [], 'a migration the base already has is not reported');
    assert.deepEqual(by.ghost, []);
  } finally {
    fx.cleanup();
  }
});
