import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditableTitle } from '../src/pages/incidents/IncidentPage';
import { UserPickerOption } from '../src/pages/incidents/common';

test('the incident title remains a precise heading when its rename action is available', () => {
  const markup = renderToStaticMarkup(createElement(EditableTitle, { value: 'Checkout incident', canEdit: true, onSave: () => {} }));
  assert.match(markup, /<h1[^>]*>Checkout incident<\/h1>/);
  assert.match(markup, /<button[^>]*aria-label="Rename incident"/);
  assert.doesNotMatch(markup, /<h1[^>]*>[^<]*<button/);
});

test('the incident people picker names each option without including avatar initials', () => {
  const markup = renderToStaticMarkup(createElement(UserPickerOption, { user: { id: 'ben', name: 'Ben' }, selected: true, onClick: () => {} }));
  assert.match(markup, /<button[^>]*aria-label="Ben"/);
  assert.match(markup, />Ben<\/span>/);
  assert.match(markup, /title="Ben"/);
});
