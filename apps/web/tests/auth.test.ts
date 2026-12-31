import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PresetMark } from '../src/pages/auth/PresetMark';

test('identity provider marks are decorative, leaving button and link names to their text', () => {
  const mark = renderToStaticMarkup(createElement(PresetMark, { preset: 'generic' }));
  assert.match(mark, /aria-hidden="true"/);
  assert.match(mark, />ID<\/span>$/);
});
