'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLinks, parseLinks } = require('../src/main/pipeline');

test('parseLinks: trims, skips blanks, dedupes', () => {
  const links = parseLinks('  https://a.com/1  \n\nhttps://a.com/1\nhttps://b.com/2\r\n');
  assert.deepEqual(links, ['https://a.com/1', 'https://b.com/2']);
});

test('parseLinks: empty textarea yields empty array', () => {
  assert.deepEqual(parseLinks('  \n \n'), []);
});

test('runLinks emits filling then submitted per link in order', async () => {
  const events = [];
  await runLinks(['https://a.com/1', 'https://b.com/2'], (u) => events.push(`${u.status}:${u.url}`));
  assert.deepEqual(events, [
    'filling:https://a.com/1',
    'submitted:https://a.com/1',
    'filling:https://b.com/2',
    'submitted:https://b.com/2',
  ]);
});
