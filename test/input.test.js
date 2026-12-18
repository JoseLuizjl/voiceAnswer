const test = require('node:test');
const assert = require('node:assert/strict');
const { shortcutParts, isLikelyQuestion } = require('../src/input');

test('displays each key separately for both default shortcuts', () => {
  assert.deepEqual(shortcutParts('CommandOrControl+Shift+Space'), ['Ctrl', 'Shift', 'Space']);
  assert.deepEqual(shortcutParts('CommandOrControl+Shift+Enter'), ['Ctrl', 'Shift', 'Enter']);
});

test('recognizes spoken questions without punctuation', () => {
  assert.equal(isLikelyQuestion('  What changed'), true);
  assert.equal(isLikelyQuestion('Wherever you go'), false);
  assert.equal(isLikelyQuestion('Ready?'), true);
  assert.equal(isLikelyQuestion(''), false);
});
