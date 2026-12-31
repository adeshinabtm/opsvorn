import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextEscalation, SnoozeControls, snoozeCountdown, snoozeTime } from '../src/pages/alerts/AlertDetail';

test('the snooze controls let responders change an active duration or end it', () => {
  const props = { snoozePending: false, endPending: false, onSnooze: () => {}, onEnd: () => {} };
  const active = renderToStaticMarkup(createElement(SnoozeControls, { ...props, snoozed: true }));
  assert.match(active, /End snooze<\/button>/);
  assert.match(active, /Change snooze<\/button>/);
  assert.match(active, /aria-haspopup="menu"/);
  const inactive = renderToStaticMarkup(createElement(SnoozeControls, { ...props, snoozed: false }));
  assert.doesNotMatch(inactive, /End snooze/);
  assert.match(inactive, />Snooze<\/button>/);
});

test('the snooze countdown explains when and whom it pages without a stray period', () => {
  const at = new Date(Date.now() + 15 * 60_000).toISOString();
  const a = { snoozedUntil: at, escalation: { policyId: 'p', policyName: 'Policy', steps: 2, next: { step: 0, loops: 0 } }, escalationStep: 0, escalationLoops: 0 };
  const snoozed = renderToStaticMarkup(createElement(NextEscalation, { a, at, timezone: 'America/New_York' }));
  assert.match(snoozed, /Paging is snoozed until <time[^>]*>[^<]+<\/time> \(15 minutes left\)\. If the alert is still open then, whoever is on call is paged again\./);
  assert.doesNotMatch(snoozed, /until in|minutes?\.\./);
  const due = renderToStaticMarkup(createElement(NextEscalation, { a: { ...a, snoozedUntil: null }, at }));
  assert.match(due, /Pages step 1 again/);
});

test('snooze times use the viewer zone and include the date across midnight', () => {
  const now = Date.parse('2026-12-31T16:36:00Z');
  const at = '2026-12-31T16:51:00Z';
  assert.equal(snoozeTime(at, 'America/New_York', now), '11:51 AM');
  assert.equal(snoozeTime(at, 'America/Chicago', now), '10:51 AM');
  assert.equal(snoozeTime('2027-01-01T05:51:00Z', 'America/New_York', now), 'Jan 1, 12:51 AM');
  assert.equal(snoozeCountdown(at, now), '15 minutes left');
  assert.equal(snoozeCountdown(at, Date.parse('2026-12-31T16:50:01Z')), '1 minute left');
  assert.equal(snoozeCountdown(at, Date.parse(at)), 'ending now');
});
