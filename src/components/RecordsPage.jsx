import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity, AlertCircle, ArrowDownToLine, Bell, Building2,
  CircleDollarSign, FilePlus2, FileText, Landmark, Mail, Plus,
  RefreshCw, Search, ShieldCheck, X,
} from 'lucide-react';
import { localData } from '../localDataClient';
import { supabase } from '../supabaseClient';
import WorkspaceSidebar from './WorkspaceSidebar';
import {
  calculateTdsAmount, clientInvoices, dueDateForInvoice, invoiceBalance,
  invoicePaid, invoiceTotal, isRuleEffective,
} from '../utils/financialRecords';
import { getInvoiceDateKey } from '../utils/invoiceDates';

const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const blankClient = () => ({ client_name: '', email: '', phone: '', address: '', gst_no: '', pan: '', state: '', state_code: '', payment_terms_days: 30 });
const money = value => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateLabel = value => value ? new Date(`${String(value).slice(0, 10)}T12:00:00`).toLocaleDateString('en-IN') : '—';
const clientAuditId = event => String(event.new_data?.id ?? event.old_data?.id ?? '');

export default function RecordsPage({ onNavigate, onNewInvoice, workspaceMode }) {
  const [section, setSection] = useState('Clients');
  const [clients, setClients] = useState([]);
  const [invoices, setInvoices] = useState([]);
  const [payments, setPayments] = useState([]);
  const [rules, setRules] = useState([]);
  const [audit, setAudit] = useState([]);
  const [reminderHistory, setReminderHistory] = useState([]);
  const [organizationId, setOrganizationId] = useState('');
  const [selectedClientId, setSelectedClientId] = useState('');
  const [search, setSearch] = useState('');
  const [clientForm, setClientForm] = useState(null);
  const [paymentForm, setPaymentForm] = useState(null);
  const [ruleForm, setRuleForm] = useState(null);
  const [tdsSelections, setTdsSelections] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const refresh = async (showLoading = true) => {
    if (showLoading) setLoading(true);
    try {
      const [clientResult, invoiceResult, paymentResult, orgResult] = await Promise.all([
        localData.from('clients').select('*').order('client_name', { ascending: true }),
        localData.from('invoices').select('*').order('id', { ascending: false }),
        localData.from('payments').select('*').order('paid_at', { ascending: false }),
        supabase.rpc('ensure_current_organization'),
      ]);
      for (const result of [clientResult, invoiceResult, paymentResult, orgResult]) {
        if (result.error) throw new Error(result.error.message);
      }
      const orgId = orgResult.data;
      setOrganizationId(orgId);
      setClients(clientResult.data || []);
      setInvoices(invoiceResult.data || []);
      setPayments(paymentResult.data || []);
      const [ruleResult, auditResult, reminderResult] = await Promise.all([
        supabase.from('financial_tax_rules').select('*').eq('organization_id', orgId).order('effective_from', { ascending: false }),
        supabase.from('financial_audit_log').select('*').eq('organization_id', orgId).order('occurred_at', { ascending: false }).limit(500),
        supabase.from('payment_reminder_log').select('*').eq('organization_id', orgId).order('sent_at', { ascending: false }).limit(1000),
      ]);
      if (ruleResult.error) throw new Error(`Could not load tax rules: ${ruleResult.error.message}`);
      if (auditResult.error) throw new Error(`Could not load audit history: ${auditResult.error.message}`);
      if (reminderResult.error) throw new Error(`Could not load reminder history: ${reminderResult.error.message}`);
      setRules(ruleResult.data || []);
      setAudit(auditResult.data || []);
      setReminderHistory(reminderResult.data || []);
    } catch (error) {
      setNotice(`Could not load Records: ${error.message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const request = window.setTimeout(() => refresh(false), 0);
    return () => window.clearTimeout(request);
  }, []);

  const selectedClient = clients.find(client => String(client.id) === String(selectedClientId));
  const filteredClients = useMemo(() => clients.filter(client => (
    [client.client_name, client.email, client.gst_no, client.pan, client.phone]
      .some(value => String(value || '').toLowerCase().includes(search.toLowerCase()))
  )), [clients, search]);
  const clientsById = useMemo(() => new Map(clients.map(client => [String(client.id), client])), [clients]);
  const tdsRulesForInvoice = invoice => rules.filter(rule => rule.tax_type === 'TDS'
    && isRuleEffective(rule, getInvoiceDateKey(invoice.date || invoice.invoice_date)));
  const totals = useMemo(() => invoices.reduce((summary, invoice) => {
    summary.invoiced += invoiceTotal(invoice);
    summary.collected += invoicePaid(invoice, payments);
    summary.outstanding += invoiceBalance(invoice, payments);
    return summary;
  }, { invoiced: 0, collected: 0, outstanding: 0 }), [invoices, payments]);

  const invoiceRows = useMemo(() => invoices.map(invoice => {
    const client = clientsById.get(String(invoice.client_id))
      || clients.find(candidate => String(candidate.client_name || '').trim().toLowerCase() === String(invoice.client_name || '').trim().toLowerCase());
    const dueDate = dueDateForInvoice(invoice, client);
    const balance = invoiceBalance(invoice, payments);
    const overdue = balance > 0 && dueDate && dueDate < today();
    return { ...invoice, client, dueDate, balance, overdue };
  }).filter(invoice => !selectedClient || String(invoice.client_id) === String(selectedClient.id)
    || String(invoice.client_name || '').trim().toLowerCase() === String(selectedClient.client_name || '').trim().toLowerCase())
    .filter(invoice => !search || [invoice.invoice_no, invoice.client_name, invoice.client?.gst_no]
      .some(value => String(value || '').toLowerCase().includes(search.toLowerCase()))),
  [invoices, clientsById, clients, payments, selectedClient, search]);

  const openClientForm = client => setClientForm({ ...(client || blankClient()), id: client?.id });

  const saveClient = async event => {
    event.preventDefault();
    if (!clientForm?.client_name?.trim() || saving) return;
    if (clientForm.gst_no && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(clientForm.gst_no.trim().toUpperCase())) {
      setNotice('Enter a valid 15-character GSTIN or leave the field blank.');
      return;
    }
    if (clientForm.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(clientForm.pan.trim().toUpperCase())) {
      setNotice('Enter a valid 10-character PAN or leave the field blank.');
      return;
    }
    if (clientForm.state_code && !/^\d{2}$/.test(clientForm.state_code)) {
      setNotice('State code must contain two digits.');
      return;
    }
    if (!Number.isInteger(Number(clientForm.payment_terms_days))
      || Number(clientForm.payment_terms_days) < 0 || Number(clientForm.payment_terms_days) > 365) {
      setNotice('Payment terms must be a whole number from 0 to 365 days.');
      return;
    }
    setSaving(true);
    const now = new Date().toISOString();
    const result = await localData.atomic(database => {
      const duplicate = database.clients.some(client => String(client.id) !== String(clientForm.id || '')
        && String(client.client_name || '').trim().toLowerCase() === clientForm.client_name.trim().toLowerCase());
      if (duplicate) throw new Error('A client with this business name already exists.');
      if (clientForm.id) {
        const index = database.clients.findIndex(client => String(client.id) === String(clientForm.id));
        if (index < 0) throw new Error('This client was removed. Refresh and try again.');
        database.clients[index] = { ...database.clients[index], ...clientForm, client_name: clientForm.client_name.trim(), updated_at: now };
        return database.clients[index].id;
      }
      const id = database.clients.reduce((max, client) => Math.max(max, Number(client.id) || 0), 0) + 1;
      database.clients.push({ ...clientForm, client_name: clientForm.client_name.trim(), id, created_at: now, updated_at: now });
      return id;
    });
    setSaving(false);
    if (result.error) { setNotice(`Could not save client: ${result.error.message}`); return; }
    setSelectedClientId(String(result.data));
    setClientForm(null);
    await refresh();
    setNotice('Client profile saved.');
  };

  const recordPayment = async event => {
    event.preventDefault();
    if (!paymentForm || saving) return;
    const amount = Math.round(Number(paymentForm.amount) * 100) / 100;
    const invoice = invoices.find(row => String(row.id) === String(paymentForm.invoice_id));
    if (!invoice || !Number.isFinite(amount) || amount <= 0 || amount > invoiceBalance(invoice, payments)) {
      setNotice('Enter an amount greater than zero and no more than the current balance.');
      return;
    }
    setSaving(true);
    const now = new Date().toISOString();
    const result = await localData.atomic(database => {
      const current = database.invoices.find(row => String(row.id) === String(paymentForm.invoice_id));
      if (!current) throw new Error('The invoice no longer exists.');
      const priorPayments = database.payments.filter(row => String(row.invoice_id) === String(current.id));
      const paid = invoicePaid(current, priorPayments);
      const balance = Math.max(0, invoiceTotal(current) - paid - (Number(current.tds_amount) || 0));
      if (amount > balance) throw new Error('The balance changed. Refresh and enter a new amount.');
      const nextPaid = paid + amount;
      current.amount_paid = nextPaid;
      current.status = nextPaid + (Number(current.tds_amount) || 0) >= invoiceTotal(current) ? 'Paid' : 'Partially Paid';
      current.updated_at = now;
      database.payments.push({
        id: database.payments.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1,
        invoice_id: current.id,
        amount,
        method: paymentForm.method,
        reference: paymentForm.reference.trim(),
        paid_at: new Date(`${paymentForm.date}T12:00:00`).toISOString(),
        created_at: now,
        updated_at: now,
      });
      return current.id;
    });
    setSaving(false);
    if (result.error) { setNotice(`Could not record payment: ${result.error.message}`); return; }
    setPaymentForm(null);
    await refresh();
    setNotice('Payment recorded. The invoice balance and audit history are updated.');
  };

  const applyTds = async invoice => {
    const applicableRules = tdsRulesForInvoice(invoice);
    const rule = applicableRules.find(item => item.id === tdsSelections[invoice.id])
      || applicableRules.find(item => item.code === invoice.tds_category);
    if (!rule) { setNotice('Add an effective TDS rule first, then choose it for this invoice.'); setSection('Tax rules'); return; }
    const client = invoice.client || clients.find(candidate => String(candidate.id) === String(invoice.client_id));
    const calculation = calculateTdsAmount({ invoice, client, invoices, payments, rule });
    if (!calculation.eligible && calculation.amount <= 0) { setNotice(calculation.reason); return; }
    setSaving(true);
    const now = new Date().toISOString();
    const result = await localData.atomic(database => {
      const current = database.invoices.find(row => String(row.id) === String(invoice.id));
      if (!current) throw new Error('Invoice not found.');
      current.tds_category = rule.code;
      current.tds_amount = Math.round(((Number(current.tds_amount) || 0) + calculation.amount + Number.EPSILON) * 100) / 100;
      current.tds_rate = Number(rule.rate);
      current.tds_rule_snapshot = { id: rule.id, code: rule.code, label: rule.label, rate: rule.rate, threshold_amount: rule.threshold_amount, threshold_basis: rule.threshold_basis, effective_from: rule.effective_from, effective_until: rule.effective_until };
      current.updated_at = now;
      return current.id;
    });
    setSaving(false);
    if (result.error) { setNotice(`Could not apply TDS: ${result.error.message}`); return; }
    await refresh();
    setNotice(`Withholding recorded: ${money(calculation.amount)}. The invoice keeps a copy of the rule used.`);
  };

  const saveRule = async event => {
    event.preventDefault();
    if (!ruleForm || saving || !organizationId) return;
    setSaving(true);
    const values = {
      organization_id: organizationId,
      tax_type: ruleForm.tax_type,
      code: ruleForm.code.trim().toUpperCase(),
      label: ruleForm.label.trim(),
      rate: Number(ruleForm.rate),
      threshold_amount: Number(ruleForm.threshold_amount) || 0,
      threshold_basis: ruleForm.threshold_basis,
      effective_from: ruleForm.effective_from,
      effective_until: ruleForm.effective_until || null,
      enabled: ruleForm.enabled !== false,
      updated_at: new Date().toISOString(),
    };
    const query = ruleForm.id
      ? supabase.from('financial_tax_rules').update(values).eq('id', ruleForm.id).eq('organization_id', organizationId)
      : supabase.from('financial_tax_rules').insert({ ...values, created_by: (await supabase.auth.getUser()).data.user?.id });
    const result = await query;
    setSaving(false);
    if (result.error) { setNotice(`Could not save tax rule: ${result.error.message}`); return; }
    setRuleForm(null);
    await refresh();
    setNotice('Effective dated tax rule saved. Existing invoices retain their stored tax calculation.');
  };

  const exportCsv = rows => {
    const quote = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
    const csv = rows.map(row => row.map(quote).join(',')).join('\r\n');
    const blobUrl = URL.createObjectURL(new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = `icanbill-${section.toLowerCase().replaceAll(' ', '-')}-${today()}.csv`;
    anchor.click();
    URL.revokeObjectURL(blobUrl);
  };

  const reports = useMemo(() => {
    const gstRows = [['Invoice', 'Date', 'Client', 'Taxable value', 'CGST', 'SGST', 'IGST', 'GST total', 'Gross total']];
    const tdsRows = [['Invoice', 'Date', 'Client', 'PAN', 'TDS category', 'TDS rate %', 'TDS withheld', 'Rule effective from']];
    const receivableRows = [['Invoice', 'Client', 'Invoice date', 'Due date', 'Gross total', 'Paid', 'TDS credited', 'Outstanding', 'Status']];
    invoices.forEach(invoice => {
      const client = clientsById.get(String(invoice.client_id));
      const date = getInvoiceDateKey(invoice.date || invoice.invoice_date) || '';
      const total = invoiceTotal(invoice);
      const paid = invoicePaid(invoice, payments);
      const due = invoiceBalance(invoice, payments);
      const taxBase = Number(invoice.assessable_value ?? ((Number(invoice.subtotal) || 0) + (Number(invoice.freight) || 0)));
      const gst = Number(invoice.cgst || 0) + Number(invoice.sgst || 0) + Number(invoice.igst || 0);
      gstRows.push([invoice.invoice_no, date, invoice.client_name, taxBase.toFixed(2), Number(invoice.cgst || 0).toFixed(2), Number(invoice.sgst || 0).toFixed(2), Number(invoice.igst || 0).toFixed(2), gst.toFixed(2), total.toFixed(2)]);
      if (Number(invoice.tds_amount) > 0) tdsRows.push([invoice.invoice_no, date, invoice.client_name, invoice.client_pan || client?.pan || '', invoice.tds_category || '', invoice.tds_rate || '', Number(invoice.tds_amount).toFixed(2), invoice.tds_rule_snapshot?.effective_from || '']);
      const dueDate = dueDateForInvoice(invoice, client) || '';
      receivableRows.push([invoice.invoice_no, invoice.client_name, date, dueDate, total.toFixed(2), paid.toFixed(2), Number(invoice.tds_amount || 0).toFixed(2), due.toFixed(2), due === 0 ? 'Paid' : dueDate < today() ? 'Overdue' : 'Due']);
    });
    return { gstRows, tdsRows, receivableRows };
  }, [invoices, clientsById, payments]);

  const invoiceActivity = selectedClient
    ? clientInvoices(selectedClient, invoices).flatMap(invoice => {
      const invoiceEvent = { id: `invoice-${invoice.id}`, kind: 'invoice', date: invoice.created_at || invoice.date, title: `Invoice ${invoice.invoice_no || `#${invoice.id}`}`, detail: `${money(invoiceTotal(invoice))} billed`, amount: invoiceTotal(invoice) };
      const paymentEvents = payments.filter(payment => String(payment.invoice_id) === String(invoice.id)).map(payment => ({ id: `payment-${payment.id}`, kind: 'payment', date: payment.paid_at || payment.created_at, title: 'Payment received', detail: `${payment.method || 'Payment'}${payment.reference ? ` · ${payment.reference}` : ''}`, amount: Number(payment.amount) || 0 }));
      const tdsEvent = Number(invoice.tds_amount) > 0 ? [{ id: `tds-${invoice.id}`, kind: 'tds', date: invoice.updated_at || invoice.created_at, title: `TDS recorded · ${invoice.tds_category || 'Category'}`, detail: `${invoice.tds_rate || 0}% withheld`, amount: Number(invoice.tds_amount) }] : [];
      return [invoiceEvent, ...paymentEvents, ...tdsEvent];
    }).concat(audit.filter(event => event.entity_type === 'client' && clientAuditId(event) === String(selectedClient.id)).map(event => ({ id: `audit-${event.id}`, kind: 'client', date: event.occurred_at, title: `Client ${event.action}`, detail: event.actor_id ? `User ${event.actor_id.slice(0, 8)}` : 'System audit event', amount: null })))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    : [];

  const navSections = ['Clients', 'Invoices', 'Payments', 'Reminders', 'Reports', 'Tax rules', 'Audit log'];

  return <div className="generator-workspace records-workspace">
    <WorkspaceSidebar activeView="records" onNavigate={onNavigate} workspaceMode={workspaceMode} />
    <main className="generator-workspace-main records-main">
      <header className="records-header">
        <div><div className="records-eyebrow"><Activity size={14} /> ICANBILL / FINANCIAL RECORDS</div><h1>Records</h1><p>Clients, invoices, payments and tax history in one place.</p></div>
        <div className="records-actions"><button type="button" className="records-button secondary" onClick={refresh} disabled={loading}><RefreshCw size={15} /> Refresh</button>{section === 'Clients' && <button type="button" className="records-button primary" onClick={() => openClientForm(null)}><Plus size={15} /> Add client</button>}{section === 'Invoices' && <button type="button" className="records-button primary" onClick={() => onNewInvoice(selectedClient)}><FilePlus2 size={15} /> Create invoice</button>}</div>
      </header>

      <section className="records-summary">
        <article><span>Clients</span><strong>{clients.length}</strong><small>Business profiles</small></article>
        <article><span>Invoiced</span><strong>{money(totals.invoiced)}</strong><small>{invoices.length} invoices</small></article>
        <article><span>Collected</span><strong>{money(totals.collected)}</strong><small>Recorded receipts</small></article>
        <article className={totals.outstanding > 0 ? 'warning' : ''}><span>Outstanding</span><strong>{money(totals.outstanding)}</strong><small>After receipts and TDS</small></article>
      </section>

      <nav className="records-tabs" aria-label="Records sections">{navSections.map(item => <button key={item} type="button" className={section === item ? 'selected' : ''} onClick={() => { setSection(item); setSearch(''); }}>{item}</button>)}</nav>
      {notice && <div className="records-notice" role="status"><AlertCircle size={15} />{notice}<button type="button" onClick={() => setNotice('')} aria-label="Dismiss"><X size={15} /></button></div>}
      {loading ? <div className="records-empty">Loading client and financial records…</div> : <>
        {section === 'Clients' && <>
          <section className="records-toolbar"><label className="records-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search business, GSTIN, PAN or email" /></label><span>{filteredClients.length} client profiles</span></section>
          {selectedClient && <section className="records-profile">
            <div className="records-profile-head"><div className="records-avatar"><Building2 size={21} /></div><div><span>CLIENT PROFILE</span><h2>{selectedClient.client_name}</h2><small>{[selectedClient.email, selectedClient.phone].filter(Boolean).join(' · ') || 'Contact details not added'}</small></div><button className="records-button secondary" onClick={() => openClientForm(selectedClient)}>Edit profile</button><button className="records-icon" onClick={() => setSelectedClientId('')} aria-label="Close client profile"><X size={17} /></button></div>
            <div className="records-profile-facts"><div><span>GSTIN</span><strong>{selectedClient.gst_no || 'Not added'}</strong></div><div><span>PAN</span><strong>{selectedClient.pan || 'Not added'}</strong></div><div><span>State / code</span><strong>{[selectedClient.state, selectedClient.state_code].filter(Boolean).join(' · ') || 'Not added'}</strong></div><div><span>Payment terms</span><strong>{selectedClient.payment_terms_days ?? 30} days</strong></div></div>
            <div className="records-profile-actions"><button className="records-button primary" onClick={() => onNewInvoice(selectedClient)}><FilePlus2 size={15} /> Create invoice</button><button className="records-button secondary" onClick={() => { setSection('Invoices'); setSearch(selectedClient.client_name); }}><FileText size={15} /> View transactions</button></div>
            <div className="records-timeline"><h3><Activity size={16} /> Activity timeline</h3>{invoiceActivity.length ? invoiceActivity.map(item => <div className="records-timeline-row" key={item.id}><span className={`timeline-dot ${item.kind}`} /><div><strong>{item.title}</strong><small>{item.detail}</small></div><time>{dateLabel(item.date)}</time>{item.amount !== null && <b>{money(item.amount)}</b>}</div>) : <p>No invoices or payments recorded for this client yet.</p>}</div>
          </section>}
          <div className="records-table-wrap"><table className="records-table"><thead><tr><th>Business</th><th>GSTIN / PAN</th><th>Terms</th><th>Invoices</th><th>Outstanding</th><th /></tr></thead><tbody>{filteredClients.map(client => { const clientBills = clientInvoices(client, invoices); const due = clientBills.reduce((sum, invoice) => sum + invoiceBalance(invoice, payments), 0); return <tr key={client.id} className={String(selectedClientId) === String(client.id) ? 'active' : ''}><td><button className="records-link" onClick={() => setSelectedClientId(String(client.id))}>{client.client_name}</button><small>{client.email || client.phone || 'No contact info'}</small></td><td>{client.gst_no || '—'}<small>{client.pan || 'PAN not added'}</small></td><td>{client.payment_terms_days ?? 30} days</td><td>{clientBills.length}</td><td><strong>{money(due)}</strong></td><td><button className="records-icon" title="Create invoice" onClick={() => onNewInvoice(client)}><FilePlus2 size={16} /></button></td></tr>; })}</tbody></table>{filteredClients.length === 0 && <div className="records-empty">No client profiles yet. Add a client to begin.</div>}</div>
        </>}

        {section === 'Invoices' && <><section className="records-toolbar"><label className="records-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search invoice number or client" /></label><select aria-label="Filter invoices by client" value={selectedClientId} onChange={event => setSelectedClientId(event.target.value)}><option value="">All clients</option>{clients.map(client => <option key={client.id} value={client.id}>{client.client_name}</option>)}</select></section><div className="records-table-wrap"><table className="records-table"><thead><tr><th>Invoice</th><th>Client</th><th>Date / due date</th><th>Taxable</th><th>GST</th><th>TDS</th><th>Total / balance</th><th>Status</th></tr></thead><tbody>{invoiceRows.map(invoice => { const gst = Number(invoice.cgst || 0) + Number(invoice.sgst || 0) + Number(invoice.igst || 0); const taxable = Number(invoice.assessable_value ?? ((Number(invoice.subtotal) || 0) + (Number(invoice.freight) || 0))); const date = getInvoiceDateKey(invoice.date || invoice.invoice_date); const applicableTdsRules = tdsRulesForInvoice(invoice); const savedRule = applicableTdsRules.find(rule => rule.code === invoice.tds_category); return <tr key={invoice.id}><td><strong>{invoice.invoice_no || `#${invoice.id}`}</strong><small>{invoice.doc_type === 'DC_CHALLAN' ? 'Delivery challan' : 'Tax invoice'}</small></td><td>{invoice.client_name || 'Unnamed client'}<small>{invoice.client?.gst_no || invoice.client_gstin || 'GSTIN unavailable'}</small></td><td>{dateLabel(date)}<small className={invoice.overdue ? 'text-danger' : ''}>Due {dateLabel(invoice.dueDate)}</small></td><td>{money(taxable)}</td><td>{money(gst)}<small>CGST {money(invoice.cgst)} · SGST {money(invoice.sgst)} · IGST {money(invoice.igst)}</small></td><td>{Number(invoice.tds_amount) ? `${money(invoice.tds_amount)} · ${invoice.tds_category || ''}` : <span className="muted">Not applied</span>}{applicableTdsRules.length > 0 && <div className="tds-action"><select aria-label={`TDS rule for ${invoice.invoice_no}`} value={tdsSelections[invoice.id] || savedRule?.id || ''} onChange={event => setTdsSelections(current => ({ ...current, [invoice.id]: event.target.value }))}><option value="">Select category</option>{applicableTdsRules.map(rule => <option key={rule.id} value={rule.id}>{rule.label} · {rule.rate}%</option>)}</select><button onClick={() => applyTds(invoice)} disabled={saving}>Apply</button></div>}</td><td><strong>{money(invoiceTotal(invoice))}</strong><small>Balance {money(invoice.balance)}</small></td><td><span className={`records-status ${invoice.balance === 0 ? 'paid' : invoice.overdue ? 'overdue' : 'due'}`}>{invoice.balance === 0 ? 'Paid' : invoice.overdue ? 'Overdue' : 'Due'}</span></td></tr>; })}</tbody></table>{invoiceRows.length === 0 && <div className="records-empty">No invoices found.</div>}</div></>}

        {section === 'Payments' && <><section className="records-toolbar"><label className="records-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search invoice, client or payment reference" /></label></section><div className="records-table-wrap"><table className="records-table"><thead><tr><th>Date</th><th>Invoice</th><th>Client</th><th>Method / reference</th><th>Amount</th></tr></thead><tbody>{payments.filter(payment => { const invoice = invoices.find(row => String(row.id) === String(payment.invoice_id)); return !search || [invoice?.invoice_no, invoice?.client_name, payment.reference, payment.method].some(value => String(value || '').toLowerCase().includes(search.toLowerCase())); }).map(payment => { const invoice = invoices.find(row => String(row.id) === String(payment.invoice_id)); return <tr key={payment.id}><td>{dateLabel(payment.paid_at || payment.created_at)}</td><td>{invoice?.invoice_no || `#${payment.invoice_id}`}</td><td>{invoice?.client_name || 'Unknown client'}</td><td>{payment.method || 'Payment'}<small>{payment.reference || 'No reference'}</small></td><td><strong>{money(payment.amount)}</strong></td></tr>; })}</tbody></table>{payments.length === 0 && <div className="records-empty">Payment entries will appear here.</div>}</div><h3 className="records-subheading">Invoices with a balance</h3><div className="records-table-wrap"><table className="records-table"><thead><tr><th>Invoice</th><th>Client</th><th>Gross</th><th>Paid</th><th>Balance</th><th /></tr></thead><tbody>{invoiceRows.filter(invoice => invoice.balance > 0).map(invoice => <tr key={invoice.id}><td>{invoice.invoice_no || `#${invoice.id}`}</td><td>{invoice.client_name || 'Unnamed client'}</td><td>{money(invoiceTotal(invoice))}</td><td>{money(invoicePaid(invoice, payments) + (Number(invoice.tds_amount) || 0))}</td><td><strong>{money(invoice.balance)}</strong></td><td><button className="records-button primary small" onClick={() => setPaymentForm({ invoice_id: invoice.id, amount: String(invoice.balance.toFixed(2)), method: 'Bank transfer', reference: '', date: today() })}><Plus size={14} /> Record payment</button></td></tr>)}</tbody></table></div></>}

        {section === 'Reminders' && <><div className="records-section-intro"><div><h2><Bell size={18} /> Payment follow-ups</h2><p>Due dates are calculated from each client’s payment terms. Due and overdue reminders are sent automatically once the email schedule is configured.</p></div></div><div className="records-table-wrap"><table className="records-table"><thead><tr><th>Invoice / client</th><th>Due date</th><th>Days late</th><th>Balance</th><th>Reminder status</th><th /></tr></thead><tbody>{invoiceRows.filter(invoice => invoice.balance > 0).sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate))).map(invoice => { const daysLate = invoice.dueDate && invoice.dueDate < today() ? Math.floor((Date.parse(`${today()}T00:00:00Z`) - Date.parse(`${invoice.dueDate}T00:00:00Z`)) / 86400000) : 0; const subject = encodeURIComponent(`Payment reminder: invoice ${invoice.invoice_no || invoice.id}`); const body = encodeURIComponent(`Hello ${invoice.client_name || ''},\n\nThis is a reminder that invoice ${invoice.invoice_no || `#${invoice.id}`} for ${money(invoice.balance)} is ${daysLate ? `${daysLate} days overdue` : `due on ${dateLabel(invoice.dueDate)}`}.\n\nPlease let us know once payment has been arranged.\n\nThank you.`); const mailto = invoice.client?.email ? `mailto:${encodeURIComponent(invoice.client.email)}?subject=${subject}&body=${body}` : ''; const latestReminder = reminderHistory.find(item => String(item.invoice_id) === String(invoice.id) && item.due_date === invoice.dueDate); return <tr key={invoice.id}><td><strong>{invoice.invoice_no || `#${invoice.id}`}</strong><small>{invoice.client_name || 'Unnamed client'}{invoice.client?.email ? ` · ${invoice.client.email}` : ' · Email not added'}</small></td><td>{dateLabel(invoice.dueDate)}</td><td><span className={`records-status ${daysLate ? 'overdue' : 'due'}`}>{daysLate ? `${daysLate} days` : 'Not overdue'}</span></td><td><strong>{money(invoice.balance)}</strong></td><td>{latestReminder?.status === 'sent' ? `Sent ${dateLabel(latestReminder.sent_at)}` : latestReminder ? 'Sending' : 'Queued'}</td><td>{mailto ? <a className="records-button secondary small" href={mailto}><Mail size={14} /> Draft email</a> : <span className="muted">Add client email first</span>}</td></tr>; })}</tbody></table>{invoiceRows.every(invoice => invoice.balance === 0) && <div className="records-empty">No outstanding invoices to remind.</div>}</div><p className="records-config-note">Automated delivery requires the `send-payment-reminders` Edge Function, a verified email sender and the daily schedule described in the production runbook. The page still lets you draft a reminder manually.</p></>}

        {section === 'Reports' && <><div className="records-report-grid">{[
          { title: 'GST report', description: 'Invoice-wise taxable values and saved CGST, SGST and IGST totals.', rows: reports.gstRows, icon: Landmark },
          { title: 'TDS register', description: 'Withholding entries and the historical rule snapshot used.', rows: reports.tdsRows, icon: ShieldCheck },
          { title: 'Receivables', description: 'Invoice balances, receipts, TDS credits and due dates.', rows: reports.receivableRows, icon: CircleDollarSign },
        ].map(report => <article key={report.title}><report.icon size={20} /><h3>{report.title}</h3><p>{report.description}</p><strong>{report.rows.length - 1} records</strong><button className="records-button secondary" onClick={() => exportCsv(report.rows)}><ArrowDownToLine size={15} /> Export CSV</button></article>)}</div><div className="records-config-note">Reports use saved invoice tax amounts. Historical records are not recalculated when rules change. Review exported statements with your tax professional before filing.</div></>}

        {section === 'Tax rules' && <><div className="records-section-intro"><div><h2>Effective dated tax rules</h2><p>Set the GST category rate and TDS category rates, thresholds and effective periods for this business.</p></div><button className="records-button primary" onClick={() => setRuleForm({ tax_type: 'GST', code: '', label: '', rate: '', threshold_amount: '0', threshold_basis: 'transaction', effective_from: today(), effective_until: '', enabled: true })}><Plus size={15} /> Add rule</button></div><div className="records-config-note">Rules only apply to transactions dated within their effective period. GST rate and TDS threshold rules are business configured; confirm them with your tax adviser. Tax rules do not automatically change previously saved invoices.</div><div className="records-table-wrap"><table className="records-table"><thead><tr><th>Type / category</th><th>Rate</th><th>Threshold</th><th>Effective period</th><th>Status today</th><th /></tr></thead><tbody>{rules.map(rule => { const effective = isRuleEffective(rule, today()); return <tr key={rule.id}><td><span className={`rule-type ${rule.tax_type.toLowerCase()}`}>{rule.tax_type}</span><strong>{rule.label}</strong><small>{rule.code}</small></td><td>{Number(rule.rate)}%</td><td>{money(rule.threshold_amount)} · {rule.threshold_basis}</td><td>{dateLabel(rule.effective_from)} – {rule.effective_until ? dateLabel(rule.effective_until) : 'No end date'}</td><td><span className={`records-status ${effective ? 'paid' : 'due'}`}>{effective ? 'Active' : rule.enabled ? 'Not effective' : 'Disabled'}</span></td><td><button className="records-button secondary small" onClick={() => setRuleForm({ ...rule, rate: String(rule.rate), threshold_amount: String(rule.threshold_amount) })}>Edit</button></td></tr>; })}</tbody></table>{rules.length === 0 && <div className="records-empty">No tax rules set. Add your business’s GST and TDS categories.</div>}</div></>}

        {section === 'Audit log' && <><div className="records-section-intro"><div><h2>Financial activity log</h2><p>Server recorded client, invoice, payment and tax-rule changes for this business.</p></div></div><div className="records-table-wrap"><table className="records-table"><thead><tr><th>When</th><th>Record</th><th>Action</th><th>User</th><th>Change summary</th></tr></thead><tbody>{audit.map(event => <tr key={event.id}><td>{new Date(event.occurred_at).toLocaleString()}</td><td>{event.entity_type} · {event.entity_id}</td><td><span className="records-status due">{event.action}</span></td><td>{event.actor_id ? event.actor_id.slice(0, 8) : 'System'}</td><td>{event.entity_type === 'client' ? event.new_data?.client_name || event.old_data?.client_name || 'Client profile' : event.entity_type === 'invoice' ? event.new_data?.invoice_no || event.old_data?.invoice_no || 'Invoice' : event.entity_type === 'tax_rule' ? `${event.new_data?.label || event.old_data?.label || 'Tax rule'} · ${event.new_data?.rate ?? event.old_data?.rate ?? ''}%` : `${money(event.new_data?.amount ?? event.old_data?.amount)} · ${event.new_data?.method || event.old_data?.method || 'Payment'}`}</td></tr>)}</tbody></table>{audit.length === 0 && <div className="records-empty">New edits to clients, invoices and payments will be recorded here.</div>}</div></>}
      </>}
    </main>

    {clientForm && <div className="records-backdrop" onMouseDown={event => event.target === event.currentTarget && !saving && setClientForm(null)}><form className="records-modal" onSubmit={saveClient}><header><div><span>CLIENT PROFILE</span><h2>{clientForm.id ? 'Edit client' : 'Add client'}</h2></div><button type="button" onClick={() => setClientForm(null)} aria-label="Close"><X size={18} /></button></header><div className="records-form-grid"><label className="wide">Business / client name<input required maxLength={160} value={clientForm.client_name || ''} onChange={event => setClientForm({ ...clientForm, client_name: event.target.value })} /></label><label>Email<input type="email" value={clientForm.email || ''} onChange={event => setClientForm({ ...clientForm, email: event.target.value })} /></label><label>Phone<input value={clientForm.phone || ''} onChange={event => setClientForm({ ...clientForm, phone: event.target.value })} /></label><label className="wide">Business address<textarea rows="2" value={clientForm.address || ''} onChange={event => setClientForm({ ...clientForm, address: event.target.value })} /></label><label>GSTIN<input maxLength={15} value={clientForm.gst_no || ''} onChange={event => setClientForm({ ...clientForm, gst_no: event.target.value.toUpperCase() })} /></label><label>PAN<input maxLength={10} value={clientForm.pan || ''} onChange={event => setClientForm({ ...clientForm, pan: event.target.value.toUpperCase() })} /></label><label>State<input value={clientForm.state || ''} onChange={event => setClientForm({ ...clientForm, state: event.target.value })} /></label><label>State code<input maxLength={2} inputMode="numeric" value={clientForm.state_code || ''} onChange={event => setClientForm({ ...clientForm, state_code: event.target.value.replace(/\D/g, '').slice(0, 2) })} /></label><label>Payment terms (days)<input type="number" min="0" max="365" value={clientForm.payment_terms_days ?? 30} onChange={event => setClientForm({ ...clientForm, payment_terms_days: Number(event.target.value) })} /></label></div><footer><button type="button" className="records-button secondary" disabled={saving} onClick={() => setClientForm(null)}>Cancel</button><button className="records-button primary" disabled={saving}>{saving ? 'Saving…' : 'Save client'}</button></footer></form></div>}

    {paymentForm && <div className="records-backdrop" onMouseDown={event => event.target === event.currentTarget && !saving && setPaymentForm(null)}><form className="records-modal narrow" onSubmit={recordPayment}><header><div><span>PAYMENT ENTRY</span><h2>Record payment</h2><small>{invoices.find(invoice => String(invoice.id) === String(paymentForm.invoice_id))?.invoice_no}</small></div><button type="button" onClick={() => setPaymentForm(null)} aria-label="Close"><X size={18} /></button></header><label>Amount<input required type="number" min="0.01" step="0.01" max={invoices.find(invoice => String(invoice.id) === String(paymentForm.invoice_id))?.balance || undefined} value={paymentForm.amount} onChange={event => setPaymentForm({ ...paymentForm, amount: event.target.value })} /></label><label>Payment method<select value={paymentForm.method} onChange={event => setPaymentForm({ ...paymentForm, method: event.target.value })}>{['Bank transfer', 'UPI', 'Cash', 'Cheque', 'Card', 'Other'].map(method => <option key={method}>{method}</option>)}</select></label><label>Reference<input value={paymentForm.reference} onChange={event => setPaymentForm({ ...paymentForm, reference: event.target.value })} placeholder="Transaction or cheque number" /></label><label>Payment date<input required type="date" value={paymentForm.date} onChange={event => setPaymentForm({ ...paymentForm, date: event.target.value })} /></label><footer><button type="button" className="records-button secondary" disabled={saving} onClick={() => setPaymentForm(null)}>Cancel</button><button className="records-button primary" disabled={saving}>{saving ? 'Saving…' : 'Save payment'}</button></footer></form></div>}

    {ruleForm && <div className="records-backdrop" onMouseDown={event => event.target === event.currentTarget && !saving && setRuleForm(null)}><form className="records-modal narrow" onSubmit={saveRule}><header><div><span>BUSINESS TAX SETTINGS</span><h2>{ruleForm.id ? 'Edit rule' : 'Add tax rule'}</h2></div><button type="button" onClick={() => setRuleForm(null)} aria-label="Close"><X size={18} /></button></header><label>Tax type<select value={ruleForm.tax_type} onChange={event => setRuleForm({ ...ruleForm, tax_type: event.target.value })}><option value="GST">GST</option><option value="TDS">TDS</option></select></label><label>Category code<input required maxLength={30} placeholder="e.g. GOODS_18 or CONTRACT" value={ruleForm.code} onChange={event => setRuleForm({ ...ruleForm, code: event.target.value.toUpperCase().replace(/\s+/g, '_') })} /></label><label>Display name<input required maxLength={120} value={ruleForm.label} onChange={event => setRuleForm({ ...ruleForm, label: event.target.value })} /></label><label>Rate (%)<input required type="number" min="0" max="100" step="0.0001" value={ruleForm.rate} onChange={event => setRuleForm({ ...ruleForm, rate: event.target.value })} /></label><label>Threshold amount<input type="number" min="0" step="0.01" value={ruleForm.threshold_amount} onChange={event => setRuleForm({ ...ruleForm, threshold_amount: event.target.value })} /></label><label>Threshold applies to<select value={ruleForm.threshold_basis} onChange={event => setRuleForm({ ...ruleForm, threshold_basis: event.target.value })}><option value="transaction">Each invoice</option><option value="cumulative">Cumulative financial year billing</option></select></label><label>Effective from<input type="date" required value={ruleForm.effective_from} onChange={event => setRuleForm({ ...ruleForm, effective_from: event.target.value })} /></label><label>Effective until (optional)<input type="date" min={ruleForm.effective_from} value={ruleForm.effective_until || ''} onChange={event => setRuleForm({ ...ruleForm, effective_until: event.target.value })} /></label><footer><button type="button" className="records-button secondary" disabled={saving} onClick={() => setRuleForm(null)}>Cancel</button><button className="records-button primary" disabled={saving}>{saving ? 'Saving…' : 'Save rule'}</button></footer></form></div>}

    <style>{styles}</style>
  </div>;
}

const styles = `
.records-workspace{background:#f5f8f8}.records-main{padding:28px 30px 50px;overflow:auto;color:#243347}.records-header,.records-section-intro,.records-profile-head{display:flex;align-items:center;justify-content:space-between;gap:16px}.records-header{margin-bottom:18px}.records-eyebrow{display:flex;align-items:center;gap:7px;color:#087d73;font-size:10px;font-weight:800;letter-spacing:.1em}.records-header h1{margin:6px 0 3px;font-size:27px;color:#203043}.records-header p,.records-section-intro p{margin:0;color:#7b8795;font-size:12px}.records-actions{display:flex;gap:8px}.records-button{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:36px;padding:0 12px;border:1px solid #dfe7ea;border-radius:8px;background:white;color:#405366;font-size:11px;font-weight:700;text-decoration:none;cursor:pointer;white-space:nowrap}.records-button.primary{border-color:#087d73;background:#087d73;color:#fff}.records-button:disabled{opacity:.6;cursor:wait}.records-button.small{min-height:30px;padding:0 8px;font-size:10px}.records-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:15px}.records-summary article{padding:14px 16px;border:1px solid #e4e9eb;border-radius:11px;background:#fff}.records-summary article span,.records-summary article small{display:block;color:#85919d;font-size:10px}.records-summary article strong{display:block;margin:6px 0;color:#253449;font-size:19px}.records-summary article.warning strong{color:#b4533d}.records-tabs{display:flex;gap:5px;overflow:auto;padding:5px;margin-bottom:15px;border:1px solid #e5ebed;border-radius:10px;background:#fff}.records-tabs button{min-height:33px;padding:0 12px;border:0;border-radius:7px;background:transparent;color:#708091;font-size:11px;font-weight:700;cursor:pointer;white-space:nowrap}.records-tabs button.selected{background:#e9f6f3;color:#087d73}.records-notice{display:flex;align-items:center;gap:8px;margin:0 0 14px;padding:11px 13px;border:1px solid #f3dbb9;border-radius:8px;background:#fff9ed;color:#8c5b1a;font-size:11px}.records-notice button{display:grid;place-items:center;margin-left:auto;border:0;background:transparent;color:inherit;cursor:pointer}.records-toolbar{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;color:#82909c;font-size:10px}.records-search{display:flex;align-items:center;gap:7px;min-width:min(420px,100%);height:36px;padding:0 10px;border:1px solid #dfe6e9;border-radius:8px;background:#fff;color:#87939f}.records-search input{width:100%;border:0;outline:0;color:#29394d;font-size:11px}.records-toolbar select,.tds-action select{height:34px;padding:0 9px;border:1px solid #dfe6e9;border-radius:7px;background:#fff;color:#566578;font-size:10px}.records-table-wrap{overflow:auto;border:1px solid #e5eaed;border-radius:11px;background:#fff}.records-table{width:100%;border-collapse:collapse;text-align:left;font-size:11px;white-space:nowrap}.records-table th{padding:11px 13px;color:#8995a1;font-size:9px;letter-spacing:.04em;text-transform:uppercase;background:#fafcfc}.records-table td{padding:12px 13px;border-top:1px solid #eff2f3;color:#526174;vertical-align:middle}.records-table td strong{color:#2a394c}.records-table td small{display:block;margin-top:4px;color:#8a96a2;font-size:9px}.records-table tr.active{background:#f5fbf9}.records-link{padding:0;border:0;background:none;color:#087d73;font-size:11px;font-weight:800;cursor:pointer}.records-icon{display:inline-grid;place-items:center;width:30px;height:30px;border:1px solid #e5ebed;border-radius:7px;background:white;color:#627384;cursor:pointer}.records-empty{padding:32px 15px;border:1px dashed #dce5e7;border-radius:10px;background:#fff;color:#84919e;text-align:center;font-size:11px}.records-profile{margin-bottom:14px;padding:18px;border:1px solid #cfe4df;border-radius:12px;background:linear-gradient(130deg,#f3fbf8,#fff)}.records-profile-head{justify-content:flex-start}.records-avatar{display:grid;place-items:center;width:44px;height:44px;border-radius:12px;background:#087d73;color:#fff}.records-profile-head>div:nth-child(2){flex:1;min-width:0}.records-profile-head span{color:#718c85;font-size:9px;font-weight:800;letter-spacing:.08em}.records-profile-head h2{margin:4px 0;color:#194b46;font-size:18px}.records-profile-head small{color:#788d8b;font-size:10px}.records-profile-facts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1px;margin-top:16px;border:1px solid #deebe7;border-radius:8px;overflow:hidden;background:#deebe7}.records-profile-facts>div{padding:10px;background:#fff}.records-profile-facts span,.records-profile-facts strong{display:block}.records-profile-facts span{color:#859592;font-size:9px}.records-profile-facts strong{margin-top:5px;color:#334e4a;font-size:11px}.records-profile-actions{display:flex;gap:8px;margin-top:12px}.records-timeline{margin-top:17px;padding-top:13px;border-top:1px solid #e4eeeb}.records-timeline h3{display:flex;align-items:center;gap:7px;margin:0 0 8px;color:#526a65;font-size:12px}.records-timeline>p{color:#86928f;font-size:10px}.records-timeline-row{display:grid;grid-template-columns:10px minmax(140px,1fr) 100px auto;align-items:center;gap:10px;padding:8px 2px;border-top:1px solid #edf2f0}.timeline-dot{width:8px;height:8px;border-radius:50%;background:#aab6c0}.timeline-dot.payment{background:#0c9b72}.timeline-dot.tds{background:#8b69c8}.timeline-dot.client{background:#d78b36}.records-timeline-row strong,.records-timeline-row small{display:block}.records-timeline-row strong{color:#394a59;font-size:10px}.records-timeline-row small,.records-timeline-row time{color:#89959d;font-size:9px}.records-timeline-row b{color:#40564f;font-size:10px}.records-subheading{margin:18px 0 9px;color:#34485b;font-size:13px}.records-status,.rule-type{display:inline-block;padding:4px 7px;border-radius:20px;background:#edf2f5;color:#667788;font-size:9px;font-weight:800}.records-status.paid{background:#e8f7ef;color:#13815c}.records-status.due{background:#fff4df;color:#a46a11}.records-status.overdue{background:#ffeded;color:#bd4848}.text-danger{color:#bd4848!important}.muted{color:#9aa4ad;font-size:9px}.tds-action{display:flex;gap:5px;margin-top:5px}.tds-action select{max-width:145px;height:28px;padding:0 5px;font-size:9px}.tds-action button{border:0;border-radius:5px;background:#e9f6f3;color:#087d73;font-size:9px;font-weight:800;cursor:pointer}.records-section-intro{margin-bottom:13px}.records-section-intro h2{display:flex;align-items:center;gap:7px;margin:0 0 5px;color:#2d4053;font-size:16px}.records-config-note{margin:13px 0;padding:11px 13px;border:1px solid #e5ecee;border-radius:9px;background:#f9fbfb;color:#75838f;font-size:10px;line-height:1.5}.records-report-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.records-report-grid article{display:flex;align-items:flex-start;flex-direction:column;gap:8px;padding:18px;border:1px solid #e5eaed;border-radius:11px;background:#fff}.records-report-grid article>svg{color:#087d73}.records-report-grid h3{margin:0;color:#304257;font-size:14px}.records-report-grid p{min-height:38px;margin:0;color:#87939e;font-size:10px;line-height:1.5}.records-report-grid article>strong{margin:4px 0;color:#405465;font-size:11px}.rule-type{margin-right:7px;background:#e7f2fc;color:#426b92}.rule-type.tds{background:#f3edfb;color:#7959a7}.records-backdrop{position:fixed;inset:0;z-index:800;display:grid;place-items:center;padding:16px;background:#17233380}.records-modal{width:min(680px,100%);max-height:min(92vh,900px);overflow:auto;padding:20px;border-radius:13px;background:#fff;box-shadow:0 22px 65px #13203340}.records-modal.narrow{width:min(440px,100%)}.records-modal header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:14px}.records-modal header span{color:#087d73;font-size:9px;font-weight:800;letter-spacing:.08em}.records-modal header h2{margin:4px 0;color:#27384d;font-size:18px}.records-modal header small{color:#87939e;font-size:10px}.records-modal header button{display:grid;place-items:center;width:30px;height:30px;border:0;border-radius:7px;background:#f1f4f5;color:#667482;cursor:pointer}.records-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.records-modal label{display:grid;gap:5px;margin-top:10px;color:#596a79;font-size:10px;font-weight:700}.records-form-grid .wide{grid-column:1/-1}.records-modal input,.records-modal textarea,.records-modal select{width:100%;min-height:36px;padding:8px 9px;border:1px solid #dde5e8;border-radius:7px;background:#fff;color:#29394d;font:inherit;font-weight:400;box-sizing:border-box}.records-modal textarea{resize:vertical}.records-modal footer{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}.records-profile-head .records-icon{flex:0 0 30px}.records-modal header small{display:block;margin-top:3px}@media(max-width:850px){.records-main{padding:22px 16px 35px}.records-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.records-report-grid{grid-template-columns:1fr}.records-profile-facts{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:600px){.records-header,.records-section-intro{align-items:flex-start;flex-direction:column}.records-actions{width:100%}.records-actions>*{flex:1}.records-toolbar{align-items:stretch;flex-direction:column}.records-search{min-width:0}.records-profile-head{flex-wrap:wrap}.records-profile-head>div:nth-child(2){min-width:calc(100% - 80px)}.records-timeline-row{grid-template-columns:9px minmax(0,1fr) auto}.records-timeline-row time{grid-column:2}.records-timeline-row b{grid-column:3;grid-row:1}.records-form-grid{grid-template-columns:1fr}.records-form-grid .wide{grid-column:auto}.records-profile-actions{flex-direction:column}.records-profile-actions>*{width:100%}}
`;
