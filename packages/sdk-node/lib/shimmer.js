// @ts-check
'use strict';

// Function wrapping for instrumentations. Wrapped functions keep their name and length, point to
// the original through a symbol and are never wrapped twice by Opsvorn.

const ORIGINAL = Symbol.for('opsvorn.original');
const WRAPPED = Symbol.for('opsvorn.wrapped');

/**
 * @template {Function} F
 * @param {F} original
 * @param {F} wrapper
 * @returns {F}
 */
function copyProps(original, wrapper) {
  try {
    Object.defineProperty(wrapper, 'name', { value: original.name, configurable: true });
    Object.defineProperty(wrapper, 'length', { value: original.length, configurable: true });
  } catch {
    // ignore
  }
  for (const key of Reflect.ownKeys(original)) {
    if (key === 'name' || key === 'length' || key === 'prototype' || key === 'arguments' || key === 'caller') continue;
    if (Object.prototype.hasOwnProperty.call(wrapper, key)) continue;
    const desc = Object.getOwnPropertyDescriptor(original, key);
    if (desc) {
      try {
        Object.defineProperty(wrapper, key, desc);
      } catch {
        // ignore
      }
    }
  }
  // Keeps `instanceof Wrapped` working for wrapped constructors.
  if (original.prototype) {
    try {
      /** @type {any} */ (wrapper).prototype = original.prototype;
    } catch {
      // ignore
    }
  }
  try {
    Object.setPrototypeOf(wrapper, Object.getPrototypeOf(original));
  } catch {
    // ignore
  }
  Object.defineProperty(wrapper, ORIGINAL, { value: original, configurable: true });
  Object.defineProperty(wrapper, WRAPPED, { value: true, configurable: true });
  return wrapper;
}

/** @param {unknown} fn */
function isWrapped(fn) {
  return typeof fn === 'function' && /** @type {any} */ (fn)[WRAPPED] === true;
}

/**
 * Replaces `target[name]` with `make(original)`. Returns false when there is nothing to wrap or it
 * is wrapped already.
 * @param {any} target
 * @param {string | symbol} name
 * @param {(original: any) => Function} make
 */
function wrap(target, name, make) {
  if (!target) return false;
  const original = target[name];
  if (typeof original !== 'function' || isWrapped(original)) return false;
  const wrapper = copyProps(original, make(original));
  const desc = Object.getOwnPropertyDescriptor(target, name);
  if (desc && !desc.writable && !desc.configurable && !desc.set) return false;
  try {
    if (desc && desc.get && !desc.set) {
      Object.defineProperty(target, name, { ...desc, get: () => wrapper });
    } else if (!desc || desc.writable || desc.set) {
      target[name] = wrapper;
    } else {
      Object.defineProperty(target, name, { ...desc, value: wrapper });
    }
  } catch {
    return false;
  }
  return target[name] === wrapper;
}

/** @param {any} target @param {string | symbol} name */
function unwrap(target, name) {
  const fn = target && target[name];
  if (!isWrapped(fn)) return;
  try {
    target[name] = fn[ORIGINAL];
  } catch {
    // ignore
  }
}

/**
 * Wraps a function value (not a property): `make(original)` with the original's properties.
 * @template {Function} F
 * @param {F} original
 * @param {(original: F) => Function} make
 * @returns {F}
 */
function wrapFunction(original, make) {
  if (typeof original !== 'function' || isWrapped(original)) return original;
  return /** @type {F} */ (copyProps(original, make(original)));
}

/** @param {unknown} fn */
function originalOf(fn) {
  return typeof fn === 'function' && /** @type {any} */ (fn)[ORIGINAL] ? /** @type {any} */ (fn)[ORIGINAL] : fn;
}

module.exports = { wrap, unwrap, wrapFunction, isWrapped, originalOf, ORIGINAL };
