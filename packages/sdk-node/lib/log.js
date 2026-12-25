// @ts-check
'use strict';

// SDK diagnostics. Silent unless OPSVORN_DEBUG is on; writes to the original stderr stream so
// console capture never sees SDK output.

const util = require('util');

const stderrWrite = process.stderr.write.bind(process.stderr);
let debugEnabled = false;

/** @param {boolean} on */
function setDebug(on) {
  debugEnabled = on;
}

function isDebug() {
  return debugEnabled;
}

/** @param {unknown[]} args */
function debug(...args) {
  if (!debugEnabled) return;
  try {
    stderrWrite(`[opsvorn] ${util.format(...args)}\n`);
  } catch {
    // stderr closed: nothing to do
  }
}

/** One line that is printed even without debug (startup summary). @param {string} line */
function info(line) {
  try {
    stderrWrite(`[opsvorn] ${line}\n`);
  } catch {
    // ignore
  }
}

module.exports = { setDebug, isDebug, debug, info };
