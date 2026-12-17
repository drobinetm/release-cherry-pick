'use strict';

const util = require('util');

// Machine readable output (--json): NDJSON events on stdout, everything meant for people on stderr. Events:
//   plan | request | resolved | needs_decision | check_failed | finding | summary | error   (schema: schemas/events.schema.json)
const state = { json: false, write: null, restore: null };

function enable() {
  if (state.json) return;
  const write = process.stdout.write.bind(process.stdout);
  const errConsole = new console.Console(process.stderr);
  const saved = { log: console.log, table: console.table, info: console.info };
  console.log = (...args) => process.stderr.write(`${util.format(...args)}\n`);
  console.info = console.log;
  console.table = (...args) => errConsole.table(...args);
  state.json = true;
  state.write = write;
  state.restore = () => {
    console.log = saved.log;
    console.table = saved.table;
    console.info = saved.info;
    state.json = false;
    state.write = null;
    state.restore = null;
  };
}

function disable() {
  if (state.restore) state.restore();
}

const enabled = () => state.json;

// One JSON object per line; a no-op when --json is off, so callers never have to check
function emit(event) {
  if (!state.json) return;
  state.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

module.exports = { enable, disable, enabled, emit };
