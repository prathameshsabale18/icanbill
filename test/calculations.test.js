import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateGstBreakdown,
  calculateItemAmount,
  calculateTotals,
  numberToWords,
} from '../src/utils/calculations.js';

test('calculates standard quantity and rate item totals', () => {
  assert.equal(calculateItemAmount({ quantity: 3, rate: 125 }), 375);
  assert.equal(calculateItemAmount({ quantity: '2', unit_price: '99.5' }), 199);
});

test('calculates square-foot and job items', () => {
  assert.equal(calculateItemAmount({ quantity: 2, rate: 10, per: 'SqFt', description: '2 x 3 Sq Ft' }), 120);
  assert.equal(calculateItemAmount({ rate: 500, per: 'Job', quantity: '' }), 500);
  assert.equal(calculateItemAmount({ rate: 20, per: 'sq.ft', totalSqft: 12.5 }), 250);
});

test('applies legacy GST totals with freight', () => {
  const result = calculateTotals([{ quantity: 2, rate: 100 }], '27ABCDE1234F1Z5', 50);
  assert.equal(result.subtotal, 200);
  assert.equal(result.assessableValue, 250);
  assert.equal(result.cgst, 22.5);
  assert.equal(result.sgst, 22.5);
  assert.equal(result.igst, 0);
  assert.equal(result.grandTotal, 295);
});

test('uses CGST and SGST for Maharashtra and IGST for another valid state', () => {
  assert.deepEqual(calculateGstBreakdown(1000, '27'), {
    cgst: 90, sgst: 90, igst: 0, totalTax: 180, grandTotal: 1180, validStateCode: true,
  });
  assert.deepEqual(calculateGstBreakdown(1000, '29'), {
    cgst: 0, sgst: 0, igst: 180, totalTax: 180, grandTotal: 1180, validStateCode: true,
  });
});

test('does not charge GST for delivery challans and flags invalid state codes', () => {
  assert.equal(calculateGstBreakdown(499.99, '29', 'DC_CHALLAN').grandTotal, 499.99);
  assert.equal(calculateGstBreakdown(499.99, 'invalid').validStateCode, false);
});

test('renders invoice amounts in words', () => {
  assert.equal(numberToWords(0), 'Zero');
  assert.equal(numberToWords(1250), 'One Thousand Two Hundred and Fifty Only');
});
