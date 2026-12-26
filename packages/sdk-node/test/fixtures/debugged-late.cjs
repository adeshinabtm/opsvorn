'use strict';

setInterval(function late() {
  debugger; // left over by somebody
  const state = { ticks: 3 };
  return state;
}, 20).unref();
