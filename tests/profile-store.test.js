'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { ProfileStore, defaultProfile } = require('../src/main/profile-store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bidnow-test-'));
}

test('save then load round-trips fields', () => {
  const store = new ProfileStore(tempDir());
  const saved = store.save({ fullName: 'Ada Lovelace', email: 'ada@example.com' });
  assert.equal(saved.fullName, 'Ada Lovelace');
  const loaded = store.load();
  assert.equal(loaded.email, 'ada@example.com');
});

test('missing file returns defaults', () => {
  const store = new ProfileStore(tempDir());
  assert.deepEqual(store.load(), defaultProfile());
});

test('corrupt file returns defaults instead of throwing', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'profile.json'), '{not json');
  const store = new ProfileStore(dir);
  assert.equal(store.load().fullName, '');
  assert.deepEqual(store.load().customAnswers, {});
});

test('merge preserves unknown/new fields and existing customAnswers', () => {
  const dir = tempDir();
  const store = new ProfileStore(dir);
  store.save({ customAnswers: { 'willing to relocate': 'yes' }, fullName: 'Old Name' });
  const loaded = store.load();
  assert.equal(loaded.fullName, 'Old Name');
  assert.equal(loaded.customAnswers['willing to relocate'], 'yes');
  assert.equal(loaded.email, ''); // default filled in
});

test('save creates the directory if missing', () => {
  const parent = tempDir();
  const store = new ProfileStore(path.join(parent, 'nested', 'data'));
  store.save({ phone: '555' });
  assert.equal(store.load().phone, '555');
});
