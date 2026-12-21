'use strict';
// Stack fixture: line numbers are asserted by test/stack.test.js.
function inner() {
  throw new Error('kaboom');
}
function outer() {
  return inner();
}
async function asyncOuter() {
  await new Promise((resolve) => setImmediate(resolve));
  inner();
}
async function handler() {
  return await asyncOuter();
}
module.exports = { outer, handler };
