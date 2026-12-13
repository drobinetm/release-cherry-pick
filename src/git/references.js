'use strict';

const { extractClassReferences, readPsr4Map, psr4Paths } = require('./conflict-context');

// What a source file needs to exist elsewhere in the tree: Blade/Laravel view names, project PHP
// classes (PSR-4) and config files. Deterministic text matching, no framework is loaded.

const VIEW_PATTERNS = [
  /@(?:include|includeIf|includeUnless|each|extends|component)\s*\(\s*['"]([\w.\-:]+)['"]/g,
  /@includeWhen\s*\([^,)]+,\s*['"]([\w.\-:]+)['"]/g,
  /\bview\s*\(\s*['"]([\w.\-:]+)['"]/g,
  /\bView::make\s*\(\s*['"]([\w.\-:]+)['"]/g
];
const CONFIG_PATTERN = /\bconfig\s*\(\s*['"]([A-Za-z_][\w-]*)(?:\.[\w.-]*)?['"]/g;

// Blade ({{-- --}}) and HTML (<!-- -->) comments are not rendered: a view or component named inside one (for example a note that says
// "the front uses <x-transactions.*>") is not a reference
function stripTemplateComments(content) {
  return String(content).replace(/\{\{--[\s\S]*?--\}\}/g, '').replace(/<!--[\s\S]*?-->/g, '');
}

function isTemplateOrPhp(filePath) {
  return /\.php$/i.test(filePath);
}

// View names used by `content` ("kpi-dashboards.inc._styles"); "pkg::view" names are package views
// that live outside the project tree and are not checked.
function extractViewReferences(content) {
  const names = new Set();
  const visible = stripTemplateComments(content);
  for (const pattern of VIEW_PATTERNS) {
    for (const match of visible.matchAll(pattern)) {
      if (!match[1].includes('::')) names.add(match[1]);
    }
  }
  return [...names];
}

// Blade components: <x-kpi-dashboard.kpi-card> -> a class (app/View/Components/KpiDashboard/KpiCard.php)
// or an anonymous component view (resources/views/components/kpi-dashboard/kpi-card.blade.php)
function extractComponentReferences(content) {
  // A name ending in a dot or a dash ("transactions.*", "kpi-") is not a component name
  return [...new Set([...stripTemplateComments(content).matchAll(/<x-([a-z0-9][a-z0-9.-]*)/g)].map(match => match[1]))].filter(name => !/[.-]$/.test(name));
}

const studly = (segment) => segment.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');

function extractConfigReferences(content) {
  return [...new Set([...content.matchAll(CONFIG_PATTERN)].map(match => match[1]))];
}

// A set of paths with exact and suffix lookups ("a/b.blade.php" matches "resources/views/a/b.blade.php")
function pathIndex(paths) {
  const set = paths instanceof Set ? paths : new Set(paths);
  const list = [...set];
  return {
    has: (file) => set.has(file),
    hasSuffix: (suffix) => set.has(suffix) || list.some(file => file.endsWith(`/${suffix}`))
  };
}

// References of one file as { kind, name, expected, satisfiedBy(index) } — "satisfiedBy" tells whether
// an index of paths contains what is referenced. `psr4` is readPsr4Map's result. Only project
// classes (those with a PSR-4 prefix) are checked: vendor classes can't be verified from here.
function referencesOf(filePath, content, psr4 = []) {
  if (!isTemplateOrPhp(filePath) || typeof content !== 'string') return [];
  const refs = [];

  for (const name of extractViewReferences(content)) {
    const relative = name.split('.').join('/');
    refs.push({
      kind: 'view',
      name,
      expected: `resources/views/${relative}.blade.php`,
      satisfiedBy: (index) => index.hasSuffix(`${relative}.blade.php`) || index.hasSuffix(`${relative}.php`)
    });
  }

  for (const name of extractComponentReferences(content)) {
    const segments = name.split('.');
    const viewPath = `components/${segments.join('/')}.blade.php`;
    const classPath = `View/Components/${segments.map(studly).join('/')}.php`;
    refs.push({
      kind: 'component',
      name,
      expected: `resources/views/${viewPath}`,
      satisfiedBy: (index) => index.hasSuffix(viewPath) || index.hasSuffix(classPath)
    });
  }

  for (const name of extractConfigReferences(content)) {
    refs.push({ kind: 'config', name, expected: `config/${name}.php`, satisfiedBy: (index) => index.has(`config/${name}.php`) });
  }

  if (/\.php$/i.test(filePath) && psr4.length > 0) {
    for (const fqcn of extractClassReferences(content.split('\n'))) {
      const expected = psr4Paths(fqcn, psr4);
      if (expected.length === 0) continue;
      refs.push({ kind: 'class', name: fqcn, expected: expected[0], satisfiedBy: (index) => expected.some(file => index.has(file)) });
    }
  }

  return refs;
}

module.exports = {
  extractComponentReferences,
  extractViewReferences,
  extractConfigReferences,
  pathIndex,
  referencesOf,
  readPsr4Map
};
