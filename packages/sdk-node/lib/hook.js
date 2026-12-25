// @ts-check
'use strict';

// Patches third-party packages as they load. Every CommonJS module, including CommonJS packages
// imported from ES modules (`import express from 'express'`), is compiled by the `.js` extension
// handler inside Module.prototype.load, so patching there sees both. It has to happen before load
// returns: since Node 20.x, load snapshots `module.exports` for the ES module loader, which would
// keep the unpatched exports. Module.prototype.load is wrapped as well, as a fallback for tools
// that replace the extension handler. The file path after the last node_modules directory gives the
// package name and file (pnpm and Yarn layouts included); the version comes from the package's
// package.json. module.registerHooks (Node 22.15+) is not used: it sees module sources, not
// exports, so it would need source rewriting to patch anything. Pure ES module packages are not
// patched; they can be instrumented manually.

/** @type {any} */
const Module = require('module');
const fs = require('fs');
const path = require('path');
const { satisfies } = require('./semver');
const { debug } = require('./log');

const NM = `${path.sep}node_modules${path.sep}`;

/**
 * @typedef {object} ModuleInfo
 * @property {string} name package name
 * @property {string} version
 * @property {string} dir package directory
 * @property {string} file path inside the package, '/'-separated
 * @property {string} filename
 */

/**
 * @typedef {object} ModuleHook
 * @property {string} integration integration name (config and debug output)
 * @property {string} module package name
 * @property {string} [versions] supported semver range
 * @property {string[]} files files inside the package to patch when they load
 * @property {(exports: any, info: ModuleInfo) => any} patch returns replacement exports, or undefined
 */

class ModuleHooks {
  constructor() {
    /** @type {Map<string, ModuleHook[]>} */
    this.hooks = new Map();
    /** @type {Map<string, string | undefined>} */
    this.versions = new Map();
    /** Patched packages (`name@version`) by integration. @type {Map<string, Set<string>>} */
    this.patched = new Map();
    /** Packages patched after they had been loaded (Opsvorn started too late for some imports). */
    /** @type {Set<string>} */
    this.late = new Set();
    /** @type {WeakSet<object>} */
    this.seen = new WeakSet();
    /** @type {Function | undefined} */
    this.origLoad = undefined;
    /** @type {Function | undefined} */
    this.wrappedLoad = undefined;
    /** @type {Function | undefined} */
    this.origJs = undefined;
    /** @type {Function | undefined} */
    this.wrappedJs = undefined;
  }

  /** @param {ModuleHook} hook */
  add(hook) {
    const list = this.hooks.get(hook.module) ?? [];
    list.push(hook);
    this.hooks.set(hook.module, list);
  }

  install() {
    if (this.origLoad) return;
    const self = this;
    const origJs = Module._extensions['.js'];
    if (typeof origJs === 'function') {
      this.origJs = origJs;
      /** @this {any} */
      const js = function (/** @type {any} */ mod, /** @type {string} */ filename) {
        const result = Reflect.apply(origJs, this, arguments);
        self.onLoad(mod, filename, false);
        return result;
      };
      this.wrappedJs = js;
      Module._extensions['.js'] = js;
    }
    const orig = Module.prototype.load;
    this.origLoad = orig;
    /** @this {any} */
    const load = function load(/** @type {string} */ filename) {
      const result = Reflect.apply(orig, this, arguments);
      self.onLoad(this, filename, false);
      return result;
    };
    this.wrappedLoad = load;
    Module.prototype.load = load;
    for (const mod of Object.values(require.cache)) {
      if (mod && mod.loaded) this.onLoad(mod, mod.filename, true);
    }
  }

  uninstall() {
    if (this.origLoad && Module.prototype.load === this.wrappedLoad) Module.prototype.load = /** @type {any} */ (this.origLoad);
    if (this.origJs && Module._extensions['.js'] === this.wrappedJs) Module._extensions['.js'] = this.origJs;
    this.origLoad = undefined;
    this.origJs = undefined;
  }

  /** @param {string} dir */
  versionOf(dir) {
    if (this.versions.has(dir)) return this.versions.get(dir);
    let version;
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
      if (typeof v === 'string') version = v;
    } catch {
      // unreadable package.json
    }
    this.versions.set(dir, version);
    return version;
  }

  /**
   * @param {any} mod
   * @param {unknown} filename
   * @param {boolean} late
   */
  onLoad(mod, filename, late) {
    if (typeof filename !== 'string') return;
    const i = filename.lastIndexOf(NM);
    if (i < 0) return;
    try {
      const rest = filename.slice(i + NM.length);
      let end = rest.indexOf(path.sep);
      if (end < 0) return;
      if (rest[0] === '@') {
        end = rest.indexOf(path.sep, end + 1);
        if (end < 0) return;
      }
      const name = path.sep === '/' ? rest.slice(0, end) : rest.slice(0, end).split(path.sep).join('/');
      const hooks = this.hooks.get(name);
      if (!hooks) return;
      const file = path.sep === '/' ? rest.slice(end + 1) : rest.slice(end + 1).split(path.sep).join('/');
      const matching = hooks.filter((h) => h.files.includes(file));
      if (!matching.length || this.seen.has(mod)) return;
      this.seen.add(mod);
      const dir = filename.slice(0, i + NM.length + end);
      const version = this.versionOf(dir) ?? '0.0.0';
      for (const h of matching) {
        if (h.versions && !satisfies(version, h.versions)) {
          debug(`${name}@${version} is outside the versions the ${h.integration} integration supports (${h.versions}), not instrumenting it`);
          continue;
        }
        try {
          const out = h.patch(mod.exports, { name, version, dir, file, filename });
          if (out !== undefined && out !== mod.exports) mod.exports = out;
          const set = this.patched.get(h.integration) ?? new Set();
          set.add(`${name}@${version}`);
          this.patched.set(h.integration, set);
          if (late) this.late.add(name);
          debug(`instrumented ${name}@${version} (${file})${late ? ' after it was loaded' : ''}`);
        } catch (err) {
          debug(`instrumenting ${name}@${version} failed`, err);
        }
      }
    } catch (err) {
      debug('module hook failed', err);
    }
  }
}

module.exports = { ModuleHooks };
