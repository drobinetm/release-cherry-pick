'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractComponentReferences, extractViewReferences, referencesOf } = require('../src/git/references');

test('a component or view named inside a Blade or HTML comment is not a reference', () => {
  const blade = [
    "{{-- @deprecated the front uses the components <x-transactions.*> (routes transactions.*). @include('legacy.partial') --}}",
    '<!-- <x-old.widget /> @include("html.commented") -->',
    '<x-reminders.table :procedure="$procedure" />',
    "@include('reminders.partial')"
  ].join('\n');
  assert.deepEqual(extractComponentReferences(blade), ['reminders.table']);
  assert.deepEqual(extractViewReferences(blade), ['reminders.partial']);
  assert.deepEqual(referencesOf('resources/views/x.blade.php', blade).map(ref => ref.name).sort(), ['reminders.partial', 'reminders.table']);
});

test('a name that ends in a dot or a dash is not a component', () => {
  assert.deepEqual(extractComponentReferences('<x-transactions.* /> <x-kpi- /> <x-forms.input />'), ['forms.input']);
});

test('multi-line comments are removed too, and the code around them still counts', () => {
  const blade = '{{--\n  <x-gone.component />\n--}}\n<x-here.component />';
  assert.deepEqual(extractComponentReferences(blade), ['here.component']);
});
