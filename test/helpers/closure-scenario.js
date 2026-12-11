'use strict';

const { simpleGit } = require('simple-git');
const { createFixture } = require('./git-fixture');

// A source branch cut from staging with the kind of history the closure has to untangle
function scenario({ missingPartial = true } = {}) {
  const fx = createFixture();
  fx.commit('composer', { 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProApp\\': 'app/' } } }) });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-9-x');
  const c = {};
  c.engine = fx.commit('kpi engine', { 'app/Kpi/Engine.php': '<?php\nnamespace ProApp\\Kpi;\nclass Engine {}\n' });
  c.tagged = fx.commit('[PB-9] dashboard', {
    'resources/views/kpi/show.blade.php': `@include('kpi.inc._styles')\n${missingPartial ? "@include('kpi.inc._missing')\n" : ''}`,
    'app/Http/Dash.php': '<?php\nuse ProApp\\Kpi\\Engine;\nuse ProApp\\Kpi\\Helper;\nuse Illuminate\\Support\\Str;\nclass Dash {}\n'
  });
  c.styles = fx.commit('styles partial', { 'resources/views/kpi/inc/_styles.blade.php': '<style></style>\n' });
  c.other = fx.commit('[PB-8] other thing', { 'app/Other.php': '<?php\nclass Other {}\n' });
  c.helper = fx.commit('[PB-8] helper', { 'app/Kpi/Helper.php': '<?php\nnamespace ProApp\\Kpi;\nclass Helper {}\n' });
  c.docs = fx.commit('docs: notes', { 'docs/notes.md': 'notes\n' });
  c.lock = fx.commit('chore: deps', { 'composer.lock': '{}\n' });
  c.style = fx.commit('style: pint', { 'app/Other.php': '<?php\nclass Other {}   \n' });
  c.touch = fx.commit('tweak dashboard', { 'app/Http/Dash.php': '<?php\nuse ProApp\\Kpi\\Engine;\nuse ProApp\\Kpi\\Helper;\nuse Illuminate\\Support\\Str;\nclass Dash { /* tweaked */ }\n' });
  c.dup = fx.commit('[PB-7] already there', { 'already.txt': 'x\n' });
  fx.push('feature/PB-9-x');
  // the same patch lands on staging under another SHA (a cherry-pick)
  fx.git('checkout', '-q', 'staging');
  fx.git('cherry-pick', c.dup);
  fx.git('push', '-q', 'origin', 'staging');
  return { fx, c, git: simpleGit(fx.work) };
}

module.exports = { scenario };
