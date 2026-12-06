// Unit test for the pure RTL text splitter used by generate-pdf.js.
// Run: npm install && node --test
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitForRTLDrawing } = require('../generate-pdf');

test('separates a digit run from surrounding Hebrew', () => {
  assert.deepEqual(splitForRTLDrawing('חשבונית 500123'), ['חשבונית ', '500123']);
});

test('keeps a punctuated number together as one token', () => {
  assert.deepEqual(splitForRTLDrawing('תאריך: 06/12/2026'), ['תאריך: ', '06/12/2026']);
});

test('pure Hebrew stays a single token', () => {
  assert.deepEqual(splitForRTLDrawing('ישראל ישראלי'), ['ישראל ישראלי']);
});

test('tokens rejoin to the original text', () => {
  const s = 'מסמך SBO 8 OINV 500123 נאסף';
  assert.equal(splitForRTLDrawing(s).join(''), s);
});
