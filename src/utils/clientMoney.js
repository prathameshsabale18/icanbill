export const invoiceValue = invoice => {
  const stored = Number(invoice.grand_total ?? invoice.amount);
  return Number.isFinite(stored) && stored >= 0
    ? stored
    : Math.max(0, (Number(invoice.subtotal) || (invoice.items || []).reduce((sum, item) =>
      sum + (Number(item.quantity) || 0) * (Number(item.rate ?? item.unit_price) || 0), 0)) +
      (Number(invoice.cgst) || 0) + (Number(invoice.sgst) || 0) + (Number(invoice.igst) || 0) +
      (Number(invoice.freight) || 0));
};

export function getInvoiceBalances(invoices, allocations) {
  const allocated = new Map();
  allocations.forEach(row => {
    const key = String(row.invoice_id);
    allocated.set(key, (allocated.get(key) || 0) + (Number(row.amount) || 0));
  });
  return invoices.map(invoice => {
    const total = invoiceValue(invoice);
    const transactionPaid = allocated.get(String(invoice.id)) || 0;
    const legacyPaid = Number(invoice.amount_paid) || 0;
    const paid = Math.min(total, Math.max(transactionPaid, legacyPaid,
      ['paid', 'successful'].includes(String(invoice.status || '').toLowerCase()) ? total : 0));
    return { ...invoice, total, paid, outstanding: Math.max(0, total - paid) };
  });
}

export function summarizeClientMoney(client, invoices, allocations) {
  const matches = invoices.filter(invoice =>
    (client.id != null && String(invoice.client_id) === String(client.id)) ||
    String(invoice.client_name || '').trim().toLowerCase() === String(client.client_name || '').trim().toLowerCase()
  );
  const balances = getInvoiceBalances(matches, allocations);
  return {
    invoices: balances,
    invoiced: balances.reduce((sum, row) => sum + row.total, 0),
    received: balances.reduce((sum, row) => sum + row.paid, 0),
    outstanding: balances.reduce((sum, row) => sum + row.outstanding, 0),
  };
}
