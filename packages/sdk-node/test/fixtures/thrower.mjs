// ESM stack fixture: line numbers are asserted by test/stack.test.js.
export async function loadUser(id) {
  await null;
  throw new RangeError(`no user ${id}`);
}
