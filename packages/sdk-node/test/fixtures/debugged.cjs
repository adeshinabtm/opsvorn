'use strict';

// A small shop for the tests of the live debugger. It takes an order every 5 ms until SIGTERM.

const { trace } = require('../../index.js');

const rates = new Map([['SAVE10', { percent: 10 }]]);

class Order {
  constructor(id) {
    this.id = id;
    this.coupon = id % 2 ? null : 'SAVE10';
    this.amount = 100 + id;
    this.items = [{ sku: 'mug', count: 2 }, { sku: 'cap', count: 1 }];
    this.card = { number: '4111', holder: 'Ada', cvv: 123 };
    this.apiToken = 'tok_live_1';
  }

  get total() {
    console.log('the getter ran');
    return this.amount;
  }

  toJSON() {
    console.log('toJSON ran');
    return {};
  }
}

function discount(order) {
  const rate = rates.get(order.coupon);
  const percent = rate ? rate.percent : 0;
  return order.amount * (1 - percent / 100); // here
}

function sum(n) {
  let total = 0;
  for (let i = 0; i < n; i++) {
    total += i % 7; // hot
  }
  return total;
}

let id = 0;
const timer = setInterval(() => {
  id++;
  const paid = trace('checkout', () => discount(new Order(id)));
  if (paid !== (100 + id) * (id % 2 ? 1 : 0.9)) console.log(`order ${id} cost ${paid}`);
  if (process.env.HOT && id % 20 === 0 && sum(2_000_000) !== 5_999_997) console.log('wrong sum');
  if (id === 40) require('./debugged-late.cjs');
}, 5);

process.on('SIGTERM', () => {
  if (process.env.EXIT === 'now') process.exit(0);
  clearInterval(timer);
});
