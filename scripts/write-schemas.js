'use strict';

// Writes the JSON Schemas of host mode to schemas/ (request, response, plan, events, run, state) from src/ai/host-schemas.js.
// With --check it only verifies that the files on disk are the ones the code produces (exit 1 otherwise).
//   node scripts/write-schemas.js [--check]

const fs = require('fs');
const path = require('path');
const { SCHEMA_FILES } = require('../src/ai/host-schemas');

const dir = path.join(__dirname, '..', 'schemas');
const render = (schema) => `${JSON.stringify(schema, null, 2)}\n`;
const check = process.argv.includes('--check');

fs.mkdirSync(dir, { recursive: true });
let stale = 0;
for (const [name, schema] of Object.entries(SCHEMA_FILES)) {
  const file = path.join(dir, name);
  const wanted = render(schema);
  if (check) {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== wanted) {
      console.error(`schemas/${name} is out of date: run node scripts/write-schemas.js`);
      stale++;
    }
  } else {
    fs.writeFileSync(file, wanted);
    console.log(`wrote schemas/${name}`);
  }
}
process.exit(stale > 0 ? 1 : 0);
