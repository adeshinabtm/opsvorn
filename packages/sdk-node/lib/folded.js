// @ts-check
'use strict';

// V8 CPU profiles (the inspector's Profiler.Profile) to folded stacks: one "root;caller;callee 12"
// line per distinct stack with its sample count, the format of Pyroscope's /ingest?format=folded.

const path = require('path');
const { fileURLToPath } = require('url');

/**
 * @typedef {{ functionName: string, url: string, lineNumber: number }} CallFrame
 * @typedef {{ id: number, callFrame: CallFrame, children?: number[], hitCount?: number }} ProfileNode
 * @typedef {{ nodes: ProfileNode[], samples?: number[] }} CpuProfile
 */

class Folder {
  /** @param {string | undefined} sourceRoot files below it are shown relative to it */
  constructor(sourceRoot) {
    this.sourceRoot = sourceRoot;
    /** @type {Map<string, string>} */
    this.locations = new Map();
  }

  /**
   * Where a script is: the path inside its package for node_modules, relative to the source root
   * for application files, otherwise as V8 reports it (`node:http`, absolute paths, URLs).
   * @param {string} url
   */
  location(url) {
    let file = url;
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file);
      } catch {
        return url;
      }
    }
    if (!path.isAbsolute(file)) return file;
    const norm = path.sep === '/' ? file : file.split(path.sep).join('/');
    const nm = norm.lastIndexOf('/node_modules/');
    if (nm !== -1) return norm.slice(nm + '/node_modules/'.length);
    if (this.sourceRoot) {
      const rel = path.relative(this.sourceRoot, file);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return path.sep === '/' ? rel : rel.split(path.sep).join('/');
    }
    return norm;
  }

  /**
   * "name (file:line)", the line being where the function is defined. `;` separates frames and a
   * newline ends a stack, so neither may appear inside a frame.
   * @param {CallFrame} cf
   */
  frame(cf) {
    const name = cf.functionName || '(anonymous)';
    let text = name;
    if (cf.url) {
      let loc = this.locations.get(cf.url);
      if (loc === undefined) {
        loc = this.location(cf.url);
        this.locations.set(cf.url, loc);
      }
      text = `${name} (${loc}${cf.lineNumber >= 0 ? `:${cf.lineNumber + 1}` : ''})`;
    }
    return text.replace(/;/g, ',').replace(/[\r\n]+/g, ' ');
  }

  /**
   * Folds a profile, leaving out idle samples so the counts are CPU samples of the profiled thread.
   * @param {CpuProfile} profile
   * @returns {{ text: string, samples: number }}
   */
  fold(profile) {
    /** @type {Map<number, ProfileNode>} */
    const byId = new Map();
    /** @type {Map<number, number>} */
    const parentOf = new Map();
    for (const node of profile.nodes) {
      byId.set(node.id, node);
      if (node.children) for (const child of node.children) parentOf.set(child, node.id);
    }
    /** @type {Map<number, number>} */
    const hits = new Map();
    if (Array.isArray(profile.samples) && profile.samples.length) {
      for (const id of profile.samples) hits.set(id, (hits.get(id) || 0) + 1);
    } else {
      for (const node of profile.nodes) if (node.hitCount) hits.set(node.id, node.hitCount);
    }
    /** @type {Map<number, string>} */
    const names = new Map();
    /** @type {Map<string, number>} */
    const stacks = new Map();
    let samples = 0;
    for (const [id, count] of hits) {
      const node = byId.get(id);
      if (!node || node.callFrame.functionName === '(idle)') continue;
      /** @type {string[]} */
      const frames = [];
      // Up to, not including, the "(root)" node (the only node without a parent).
      for (let cur = id; parentOf.has(cur); cur = /** @type {number} */ (parentOf.get(cur))) {
        let name = names.get(cur);
        if (name === undefined) {
          name = this.frame(/** @type {ProfileNode} */ (byId.get(cur)).callFrame);
          names.set(cur, name);
        }
        frames.push(name);
      }
      if (!frames.length) continue;
      const stack = frames.reverse().join(';');
      stacks.set(stack, (stacks.get(stack) || 0) + count);
      samples += count;
    }
    let text = '';
    for (const [stack, count] of stacks) text += `${stack} ${count}\n`;
    return { text, samples };
  }
}

module.exports = { Folder };
