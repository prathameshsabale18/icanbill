import test from 'node:test';
import assert from 'node:assert/strict';
import { getInvoiceBalances, summarizeClientMoney } from '../src/utils/clientMoney.js';

test('invoice balances add partial allocations and cap overpayment at invoice total', () => {
  const invoices = [{ id: 1, amount: 100 }, { id: 2, amount: 60 }];
  const allocations = [
    { invoice_id: 1, amount: 25 }, { invoice_id: 1, amount: 35 },
    { invoice_id: 2, amount: 75 },
  ];
  assert.deepEqual(getInvoiceBalances(invoices, allocations).map(row => [row.paid, row.outstanding]), [[60, 40], [60, 0]]);
});

test('client summary reuses existing invoice rows and sums transaction balances', () => {
  const client = { id: 7, client_name: 'Acme' };
  const invoices = [
    { id: 1, client_id: 7, client_name: 'Acme', amount: 100 },
    { id: 2, client_name: 'Other', amount: 30 },
  ];
  const summary = summarizeClientMoney(client, invoices, [{ invoice_id: 1, amount: 40 }]);
  assert.equal(summary.invoices.length, 1);
  assert.equal(summary.invoiced, 100);
  assert.equal(summary.received, 40);
  assert.equal(summary.outstanding, 60);
});

test('legacy invoice payment fields remain represented until new allocations exist', () => {
  const [row] = getInvoiceBalances([{ id: 4, amount: 50, amount_paid: 12 }], []);
  assert.equal(row.paid, 12);
  assert.equal(row.outstanding, 38);
});
