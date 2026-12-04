import { calculateInvoiceReportTotals } from './invoiceReportPdf';
import { getInvoiceDateKey } from './invoiceDates';

export function invoiceTotal(invoice) {
  const saved = Number(invoice?.grand_total ?? invoice?.amount);
  return Number.isFinite(saved) && saved > 0
    ? saved
    : calculateInvoiceReportTotals(invoice || {}).grandTotal;
}

export function invoicePaid(invoice, payments = []) {
  const rows = payments.filter(payment => String(payment.invoice_id) === String(invoice?.id));
  const amount = rows.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
  if (rows.length) return Math.min(invoiceTotal(invoice), amount);
  const saved = Number(invoice?.amount_paid);
  if (Number.isFinite(saved) && saved > 0) return Math.min(invoiceTotal(invoice), saved);
  return ['paid', 'successful'].includes(String(invoice?.status || '').toLowerCase())
    ? invoiceTotal(invoice)
    : 0;
}

export function invoiceBalance(invoice, payments = []) {
  return Math.max(0, invoiceTotal(invoice) - invoicePaid(invoice, payments)
    - (Number(invoice?.tds_amount) || 0));
}

export function invoiceClientKey(invoice) {
  return String(invoice?.client_name || invoice?.clientName || '').trim().toLocaleLowerCase();
}

export function clientInvoices(client, invoices = []) {
  const id = String(client?.id ?? '');
  const key = String(client?.client_name || '').trim().toLocaleLowerCase();
  return invoices.filter(invoice => (
    (invoice.client_id !== undefined && invoice.client_id !== null && String(invoice.client_id) === id)
    || (invoiceClientKey(invoice) && invoiceClientKey(invoice) === key)
  ));
}

export function dueDateForInvoice(invoice, client) {
  const dateKey = getInvoiceDateKey(invoice?.date || invoice?.invoice_date);
  if (!dateKey) return null;
  const storedTerms = invoice?.client_payment_terms_days ?? client?.payment_terms_days;
  const terms = storedTerms === undefined || storedTerms === null || storedTerms === ''
    ? 30
    : Math.max(0, Number(storedTerms) || 0);
  const [year, month, day] = dateKey.split('-').map(Number);
  const due = new Date(Date.UTC(year, month - 1, day + terms));
  return due.toISOString().slice(0, 10);
}

export function isRuleEffective(rule, dateValue) {
  const date = String(dateValue || '').slice(0, 10);
  return Boolean(rule?.enabled !== false && date && rule.effective_from <= date
    && (!rule.effective_until || rule.effective_until >= date));
}

export function calculateTdsAmount({ invoice, client, invoices = [], rule }) {
  const dateKey = getInvoiceDateKey(invoice?.date || invoice?.invoice_date);
  if (!rule || !isRuleEffective(rule, dateKey)) return { amount: 0, eligible: false, reason: 'No effective rule' };
  const base = Math.max(0, Number(invoice?.assessable_value ?? invoice?.subtotal ?? invoice?.amount) || 0);
  const threshold = Math.max(0, Number(rule.threshold_amount) || 0);
  let thresholdValue = base;
  if (rule.threshold_basis === 'cumulative') {
    const invoiceYear = Number(dateKey.slice(0, 4));
    const financialYearStart = Number(dateKey.slice(5, 7)) >= 4 ? invoiceYear : invoiceYear - 1;
    thresholdValue = clientInvoices(client, invoices).filter(existing => {
      const existingDate = getInvoiceDateKey(existing.date || existing.invoice_date);
      if (!existingDate || existing.id === invoice?.id) return false;
      const existingYear = Number(existingDate.slice(0, 4));
      const start = Number(existingDate.slice(5, 7)) >= 4 ? existingYear : existingYear - 1;
      return start === financialYearStart && existingDate <= dateKey
        && String(existing.tds_category || '') === String(rule.code);
    }).reduce((sum, existing) => sum + Math.max(0, Number(existing.assessable_value ?? existing.subtotal ?? existing.amount) || 0), base);
  }
  if (thresholdValue <= threshold) return { amount: 0, eligible: false, reason: `Threshold not reached (${thresholdValue.toFixed(2)} / ${threshold.toFixed(2)})` };
  const rate = Math.max(0, Number(rule.rate) || 0);
  const alreadyWithheld = Number(invoice?.tds_amount) || 0;
  const computed = Math.round((base * rate / 100 + Number.EPSILON) * 100) / 100;
  return { amount: Math.max(0, computed - alreadyWithheld), eligible: true, reason: `${rate}% on this invoice` };
}
