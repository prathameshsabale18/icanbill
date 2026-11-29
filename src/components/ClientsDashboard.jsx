import React, { useEffect, useMemo, useState } from 'react';
import { Activity, AlertCircle, Check, Clock3, FilePlus2, FileText, PackagePlus, Plus, RefreshCw, Search, Trash2, UsersRound, X } from 'lucide-react';
import { localData } from '../localDataClient';
import WorkspaceSidebar from './WorkspaceSidebar';
import { getInvoiceDateKey } from '../utils/invoiceDates';
import { calculateInvoiceReportTotals } from '../utils/invoiceReportPdf';
import { clientGroupKey, invoiceClientGst, invoiceClientName } from '../utils/clientIdentity';

const blankOrder = { clientId: '', requirement: '', quantity: '', neededBy: '', notes: '', status: 'New' };
const blankClient = { client_name: '', email: '', phone: '', address: '', gst_no: '', state: '' };
const money = value => `Rs. ${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ageInDays = value => {
  const dateKey = getInvoiceDateKey(value);
  if (!dateKey) return null;
  const [year, month, day] = dateKey.split('-').map(Number);
  const invoiceTime = Date.UTC(year, month - 1, day);
  const now = new Date();
  const todayTime = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.floor((todayTime - invoiceTime) / 86400000));
};
const invoiceBelongsToClient = (invoice, client) => {
  const invoiceName = clientGroupKey(invoiceClientName(invoice));
  const clientName = clientGroupKey(client.client_name);
  const invoiceGst = String(invoiceClientGst(invoice)).trim().toLowerCase();
  const clientGst = String(client.gst_no || '').trim().toLowerCase();
  // Firm name is authoritative. GST is only a fallback for legacy invoices
  // that do not carry a client name; this keeps firms sharing a GSTIN separate.
  if (invoiceName && clientName) return invoiceName === clientName;
  return Boolean(invoiceGst && clientGst && invoiceGst === clientGst);
};

export default function ClientsDashboard({ onNavigate, onNewInvoice, activeView = 'clients', workspaceMode = 'business' }) {
  const [clients, setClients] = useState([]);
  const [invoices, setInvoices] = useState([]);
  const [invoiceItems, setInvoiceItems] = useState({});
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedClientId, setSelectedClientId] = useState('all');
  const [search, setSearch] = useState('');
  const [orderFilter, setOrderFilter] = useState('All');
  const [paymentFilter, setPaymentFilter] = useState('Overdue');
  const [orderForm, setOrderForm] = useState(null);
  const [clientForm, setClientForm] = useState(null);
  const [clientSaving, setClientSaving] = useState(false);
  const [notice, setNotice] = useState('');

  const refresh = async () => {
    setLoading(true);
    const [{ data: clientRows }, { data: invoiceRows, error }, { data: orderRows, error: orderError }] = await Promise.all([
      localData.from('clients').select('*').order('client_name', { ascending: true }),
      localData.from('invoices').select('*, clients(*)').order('id', { ascending: false }),
      localData.from('orders').select('*').order('created_at', { ascending: false }),
    ]);
    if (error) setNotice(error.message);
    if (orderError) setNotice(orderError.message);
    const known = new Set((clientRows || []).map(client => clientGroupKey(client.client_name)));
    const invoiceClients = (invoiceRows || []).reduce((result, invoice) => {
      const name = invoiceClientName(invoice);
      const gst = invoiceClientGst(invoice);
      const key = clientGroupKey(name);
      if (name && !known.has(key)) {
        known.add(key);
        result.push({ id: `invoice-client:${name}:${gst}`, client_name: name, gst_no: gst, address: '', source: 'invoice' });
      }
      return result;
    }, []);
    const normalizedInvoices = (invoiceRows || []).map(invoice => ({
      ...invoice,
      client_name: invoiceClientName(invoice),
      client_gstin: invoiceClientGst(invoice)
    }));
    const invoiceIds = normalizedInvoices.map(invoice => invoice.id).filter(Boolean);
    const { data: itemRows } = invoiceIds.length
      ? await localData.from('invoice_items').select('*').in('invoice_id', invoiceIds)
      : { data: [] };
    const itemsByInvoice = (itemRows || []).reduce((result, item) => {
      (result[item.invoice_id] ||= []).push(item);
      return result;
    }, {});
    const mergedClients = new Map();
    [...(clientRows || []), ...invoiceClients].forEach(client => {
      const key = clientGroupKey(client.client_name);
      if (!mergedClients.has(key)) mergedClients.set(key, client);
    });
    setClients([...mergedClients.values()]);
    setInvoices(normalizedInvoices.map(invoice => ({ ...invoice, items: itemsByInvoice[invoice.id] || [] })));
    setInvoiceItems(itemsByInvoice);
    setOrders(orderRows || []);
    setLoading(false);
  };
  useEffect(() => { refresh(); }, []);

  const clientsById = useMemo(() => new Map(clients.map(client => [String(client.id), client])), [clients]);
  const selectedClient = selectedClientId === 'all' ? null : clientsById.get(String(selectedClientId));
  const scopedOrders = useMemo(() => selectedClient ? orders.filter(order => String(order.clientId) === String(selectedClient.id)) : orders, [orders, selectedClient]);
  const scopedInvoices = useMemo(() => selectedClient ? invoices.filter(invoice => invoiceBelongsToClient(invoice, selectedClient)) : invoices, [invoices, selectedClient]);
  const selectedClientItems = useMemo(() => scopedInvoices.flatMap(invoice => (invoiceItems[invoice.id] || invoice.items || []).map(item => ({ ...item, invoiceNo: invoice.invoice_no, invoiceId: invoice.id }))), [scopedInvoices, invoiceItems]);
  const scopedVisibleOrders = useMemo(() => scopedOrders.filter(order => {
    const client = clientsById.get(String(order.clientId));
    return (orderFilter === 'All' || order.status === orderFilter) && (!search || [client?.client_name, order.requirement, order.notes].some(value => String(value || '').toLowerCase().includes(search.toLowerCase())));
  }), [scopedOrders, clientsById, orderFilter, search]);
  const allPaymentRows = useMemo(() => scopedInvoices.map(invoice => {
      const age = ageInDays(invoice.date || invoice.invoice_date); const status = String(invoice.status || '').toLowerCase();
    const bucket = age !== null && age >= 45 ? 'Overdue' : 'Upcoming';
    const value = calculateInvoiceReportTotals(invoice).grandTotal;
    return { ...invoice, age, bucket, value, paid: status === 'paid' || status === 'successful' };
  }).filter(row => !row.paid && row.age !== null), [scopedInvoices]);
  const paymentRows = useMemo(() => allPaymentRows.filter(row => paymentFilter === 'All' || row.bucket === paymentFilter).sort((a, b) => (b.age || 0) - (a.age || 0)), [allPaymentRows, paymentFilter]);
  const dueSummary = useMemo(() => allPaymentRows.reduce((result, invoice) => {
    const key = invoice.bucket.toLowerCase();
    result[key] += invoice.value; result[`${key}Count`] += 1; return result;
  }, { overdue: 0, upcoming: 0, overdueCount: 0, upcomingCount: 0 }), [allPaymentRows]);
  const selectedPending = useMemo(() => scopedInvoices.reduce((total, invoice) => {
    const status = String(invoice.status || '').toLowerCase();
    return status === 'paid' || status === 'successful' ? total : total + calculateInvoiceReportTotals(invoice).grandTotal;
  }, 0), [scopedInvoices]);
  const selectedPendingCount = useMemo(() => scopedInvoices.filter(invoice => {
    const status = String(invoice.status || '').toLowerCase();
    return !['paid', 'successful'].includes(status);
  }).length, [scopedInvoices]);
  const saveOrder = async event => {
    event.preventDefault();
    if (!orderForm.clientId || !orderForm.requirement.trim()) return;
    const now = new Date().toISOString();
    const result = await localData.atomic(database => {
      const current = orderForm.id
        ? database.orders.find(item => String(item.id) === String(orderForm.id))
        : null;
      if (orderForm.id && !current) {
        throw new Error('This requirement no longer exists. Refresh and try again.');
      }
      const id = current
        ? current.id
        : database.orders.reduce((maximum, item) =>
          Number.isFinite(Number(item.id)) ? Math.max(maximum, Number(item.id)) : maximum
        , 0) + 1;
      const next = {
        ...current,
        ...orderForm,
        id,
        createdAt: orderForm.createdAt || now,
        created_at: current?.created_at || now,
        updated_at: now,
      };
      if (current) {
        database.orders = database.orders.map(item =>
          String(item.id) === String(id) ? next : item
        );
      } else {
        database.orders.unshift(next);
      }
      return next;
    });
    if (result.error) {
      setNotice(`Could not save requirement: ${result.error.message}`);
      return;
    }
    setOrders(current => orderForm.id
      ? current.map(item => String(item.id) === String(orderForm.id) ? result.data : item)
      : [result.data, ...current]);
    setOrderForm(null);
    setNotice(orderForm.id ? 'Requirement updated.' : 'New requirement recorded.');
  };
  const updateOrderStatus = async (id, status) => {
    const { error: updateError } = await localData.from('orders')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id);
    if (updateError) {
      setNotice(`Could not update requirement: ${updateError.message}`);
      return;
    }
    setOrders(current => current.map(item =>
      String(item.id) === String(id) ? { ...item, status } : item
    ));
  };
  const openOrderForm = () => setOrderForm({ ...blankOrder, clientId: selectedClient?.id || '' });
  const deleteOrder = async order => {
    if (!window.confirm(`Delete the requirement “${order.requirement}”?`)) return;
    const { error: deleteError } = await localData.from('orders').delete().eq('id', order.id);
    if (deleteError) {
      setNotice(`Could not delete requirement: ${deleteError.message}`);
      return;
    }
    setOrders(current => current.filter(item => item.id !== order.id));
    setNotice('Requirement deleted.');
  };
  const generateInvoice = order => {
    const client = clientsById.get(String(order.clientId));
    onNewInvoice(client, order);
  };
  const saveClient = async event => {
    event.preventDefault();
    if (!clientForm || clientSaving) return;
    const clientName = clientForm.client_name.trim();
    if (!clientName) {
      setNotice('Enter a customer name.');
      return;
    }
    setClientSaving(true);
    setNotice('');
    const now = new Date().toISOString();
    const result = await localData.atomic(database => {
      if (database.clients.some(client =>
        clientGroupKey(client.client_name) === clientGroupKey(clientName)
      )) {
        throw new Error('A customer with this name already exists.');
      }
      const id = database.clients.reduce((maximum, client) =>
        Number.isFinite(Number(client.id)) ? Math.max(maximum, Number(client.id)) : maximum
      , 0) + 1;
      database.clients.push({
        ...clientForm,
        client_name: clientName,
        id,
        created_at: now,
        updated_at: now,
      });
      return id;
    });
    if (result.error) {
      setNotice(`Could not save customer: ${result.error.message}`);
      setClientSaving(false);
      return;
    }
    await refresh();
    setSelectedClientId(String(result.data));
    setClientForm(null);
    setClientSaving(false);
    setNotice('Customer saved.');
  };

  return <>
    <style>{styles + visibilityStyles + orderStyles + detailStyles + layoutStyles}</style>
    <div className="ops-shell"><WorkspaceSidebar activeView={activeView} onNavigate={onNavigate} workspaceMode={workspaceMode} /><main className="ops-main">
      <header className="ops-header"><div><div className="ops-eyebrow"><Activity size={14} /> ICANBILL / CLIENTS</div><h1>{selectedClient ? selectedClient.client_name : 'Clients'}</h1><p>{selectedClient ? 'Invoices, requirements, and payment activity for this client.' : 'Manage customer details, incoming work, and payment follow-ups.'}</p></div><div className="ops-actions"><button className="ops-secondary" onClick={() => setClientForm({ ...blankClient })}><Plus size={15} /> Add client</button><button className="ops-icon" onClick={refresh} title="Refresh" aria-label="Refresh client data"><RefreshCw size={16} /></button></div></header>
      <section className="client-switcher"><div className="switcher-icon"><UsersRound size={20} /></div><div><span>VIEWING CLIENT</span><strong>{selectedClient ? selectedClient.client_name : 'All clients'}</strong></div><select aria-label="Select client" value={selectedClientId} onChange={event => setSelectedClientId(event.target.value)}><option value="all">All clients</option>{clients.map(client => <option key={client.id} value={client.id}>{client.client_name}</option>)}</select>{selectedClient && <small>{selectedClient.gst_no || 'GSTIN not added'}</small>}</section>
      {selectedClient && <section className="client-focus"><div className="client-focus-head"><div className="client-identity"><div className="client-focus-avatar">{String(selectedClient.client_name || '?').slice(0, 1).toUpperCase()}</div><div><span>CLIENT ACCOUNT</span><h2>{selectedClient.client_name}</h2><small>{selectedClient.gst_no || 'GSTIN not added'}{selectedClient.address ? ` · ${selectedClient.address}` : ''}</small></div></div><button className="ops-secondary" onClick={() => onNewInvoice(selectedClient)}><FilePlus2 size={15} /> Create invoice</button></div><div className="client-focus-metrics"><div><span>Outstanding balance</span><strong>{money(selectedPending)}</strong></div><div><span>Unpaid invoices</span><strong>{selectedPendingCount}</strong></div><div><span>Items supplied</span><strong>{selectedClientItems.length}</strong></div><div><span>Open requirements</span><strong>{scopedOrders.filter(order => order.status !== 'Completed').length}</strong></div></div></section>}
      {notice && <div className="ops-notice">{notice}<button onClick={() => setNotice('')}><X size={14} /></button></div>}
      <section className="ops-stats"><Stat icon={<AlertCircle size={22} />} label="OVERDUE · 45+ DAYS" value={money(dueSummary.overdue)} hint={`${dueSummary.overdueCount} unpaid invoice${dueSummary.overdueCount === 1 ? '' : 's'} at least 45 days old`} tone="red" /><Stat icon={<Clock3 size={20} />} label="UNPAID · UNDER 45 DAYS" value={money(dueSummary.upcoming)} hint={`${dueSummary.upcomingCount} unpaid invoice${dueSummary.upcomingCount === 1 ? '' : 's'} under 45 days old`} tone="green" /><Stat icon={<PackagePlus size={20} />} label="OPEN REQUIREMENTS" value={scopedOrders.filter(order => order.status !== 'Completed').length} hint="Work not yet completed" tone="teal" /><Stat icon={<Check size={20} />} label="COMPLETED REQUIREMENTS" value={scopedOrders.filter(order => order.status === 'Completed').length} hint="Ready for invoicing" tone="green" /></section>
      {selectedClient && <section className="client-detail-grid"><div className="detail-card combined-detail-card"><div className="detail-card-head"><div><span>CLIENT ACTIVITY</span><h3>All bills, amounts & supplied items</h3></div><strong>{selectedPendingCount} pending · {scopedInvoices.length} total bills</strong></div>{scopedInvoices.length ? <div className="activity-table"><div className="activity-table-head"><span>Bill / date</span><span>Items supplied</span><span>Amount / status</span></div>{scopedInvoices.map(invoice => { const status = String(invoice.status || 'Pending'); const paid = ['paid', 'successful'].includes(status.toLowerCase()); const items = invoiceItems[invoice.id] || invoice.items || []; const total = calculateInvoiceReportTotals(invoice).grandTotal; return <div className="activity-row" key={invoice.id}><div className="activity-bill"><strong>#{invoice.invoice_no || '—'}</strong><span>{invoice.date || invoice.invoice_date || 'No date'}</span></div><div className="activity-items">{items.length ? items.slice(0, 3).map((item, index) => <span key={`${invoice.id}-${index}`}>{item.description || item.item_name || 'Unnamed item'} <b>×{item.quantity || 1}</b></span>) : <span className="muted-item">No line items recorded</span>}{items.length > 3 && <small>+{items.length - 3} more items</small>}</div><div className="activity-amount"><strong>{money(total)}</strong><span className={paid ? 'paid-text' : 'pending-text'}>{paid ? 'Paid' : 'Pending'}</span></div></div>; })}</div> : <div className="detail-empty">No bills recorded for this client.</div>}</div></section>}
      <section className="ops-grid">
        <div className="ops-card"><div className="card-head"><div><span>INCOMING WORK</span><h2>{selectedClient ? `${selectedClient.client_name}'s requirements` : 'Orders & requirements'}</h2></div><button className="ops-secondary" onClick={openOrderForm}><Plus size={15} /> Add requirement</button></div><div className="ops-toolbar"><label className="ops-search"><Search size={15} /><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Search requirement" /></label><select value={orderFilter} onChange={event => setOrderFilter(event.target.value)}><option>All</option><option>New</option><option>In progress</option><option>Completed</option></select></div>{scopedVisibleOrders.length ? <div>{scopedVisibleOrders.map(order => { const client = clientsById.get(String(order.clientId)); return <div className="requirement-row" key={order.id}><div className="row-icon"><PackagePlus size={16} /></div><div className="row-copy"><strong>{order.requirement}</strong><span>{client?.client_name || 'Unknown client'} {order.quantity && `· Qty ${order.quantity}`}</span>{order.notes && <small>{order.notes}</small>}</div><div className="row-meta">{order.neededBy && <span>Need by {order.neededBy}</span>}<select value={order.status} onChange={event => updateOrderStatus(order.id, event.target.value)}><option>New</option><option>In progress</option><option>Completed</option></select>{order.status === 'Completed' && <button type="button" className="generate-order" onClick={() => generateInvoice(order)}><FilePlus2 size={13} /> Generate invoice</button>}<button type="button" className="delete-order" onClick={() => deleteOrder(order)} title="Delete requirement" aria-label={`Delete ${order.requirement}`}><Trash2 size={14} /></button></div></div>; })}</div> : <Empty icon={<PackagePlus size={26} />} title="No requirements recorded yet" text={selectedClient ? 'Record the first requirement for this client.' : 'Choose a client or record a new requirement.'} onClick={openOrderForm} />}</div>
        <div className={`ops-card payment-card ${paymentFilter === 'Overdue' ? 'overdue-focus' : ''}`}><div className="card-head"><div><span>COLLECTIONS · {selectedClient ? selectedClient.client_name : 'ALL CLIENTS'}</span><h2>{paymentFilter === 'Overdue' ? 'Act on overdue payments' : 'Upcoming payments'}</h2></div><FileText size={18} className="head-icon" /></div><div className="cycle-guide"><Cycle color="red" title="45+ days" text="Overdue — act now" /><Cycle color="green" title="Under 45 days" text="Upcoming payment" /></div><div className="due-toolbar"><strong>{paymentRows.length} {paymentFilter === 'Overdue' ? 'overdue' : 'upcoming'} payment{paymentRows.length === 1 ? '' : 's'}</strong><select value={paymentFilter} onChange={event => setPaymentFilter(event.target.value)}><option value="Overdue">45+ days overdue</option><option value="Upcoming">Upcoming under 45 days</option><option value="All">All unpaid</option></select></div>{loading ? <Empty compact title="Loading payment data…" /> : paymentRows.length ? <div>{paymentRows.slice(0, 8).map(row => <div className="payment-row" key={row.id}><div className={`payment-badge ${row.bucket.toLowerCase()}`}>{row.bucket === 'Overdue' ? <AlertCircle size={18} /> : <Check size={17} />}</div><div className="row-copy"><strong>{row.client_name || 'Unnamed client'}</strong><span>#{row.invoice_no || '—'} · {row.age} days old</span></div><div className="payment-value"><strong>{money(row.value)}</strong><span className={row.bucket.toLowerCase()}>{row.bucket}</span></div></div>)}</div> : <Empty compact icon={<Check size={26} />} title={paymentFilter === 'Overdue' ? 'No overdue payments' : 'No upcoming payments'} text={paymentFilter === 'Overdue' ? 'Everything is within the 45-day payment limit.' : 'No unpaid invoices are currently under 45 days old.'} />}</div>
      </section>
      <section className="ops-footer"><div><UsersRound size={17} /><div><strong>Need to invoice a client?</strong><span>{selectedClient ? `Open the invoice generator for ${selectedClient.client_name}.` : 'Choose a client first to prefill the invoice.'}</span></div></div><button className="ops-secondary" onClick={() => onNewInvoice(selectedClient)}><FilePlus2 size={15} /> Create invoice</button></section>
    </main></div>
    {clientForm && <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && !clientSaving && setClientForm(null)}><form className="ops-modal" onSubmit={saveClient}><div className="modal-head"><div><span>CUSTOMER RECORD</span><h2>Add a customer</h2></div><button type="button" disabled={clientSaving} onClick={() => setClientForm(null)} aria-label="Close"><X size={18} /></button></div><label>Customer name<input required autoFocus value={clientForm.client_name} onChange={event => setClientForm(current => ({ ...current, client_name: event.target.value }))} /></label><div className="form-two-col"><label>Email<input type="email" value={clientForm.email} onChange={event => setClientForm(current => ({ ...current, email: event.target.value }))} /></label><label>Phone<input type="tel" value={clientForm.phone} onChange={event => setClientForm(current => ({ ...current, phone: event.target.value }))} /></label></div><label>Address<textarea rows="2" value={clientForm.address} onChange={event => setClientForm(current => ({ ...current, address: event.target.value }))} /></label><div className="form-two-col"><label>GSTIN<input value={clientForm.gst_no} onChange={event => setClientForm(current => ({ ...current, gst_no: event.target.value }))} /></label><label>State<input value={clientForm.state} onChange={event => setClientForm(current => ({ ...current, state: event.target.value }))} /></label></div><div className="modal-actions"><button type="button" className="ops-secondary" disabled={clientSaving} onClick={() => setClientForm(null)}>Cancel</button><button className="ops-primary" disabled={clientSaving}><Check size={15} /> {clientSaving ? 'Saving…' : 'Save customer'}</button></div></form></div>}
    {orderForm && <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && setOrderForm(null)}><form className="ops-modal" onSubmit={saveOrder}><div className="modal-head"><div><span>{orderForm.id ? 'UPDATE REQUIREMENT' : 'NEW REQUIREMENT'}</span><h2>{orderForm.id ? 'Update order' : 'Record an order'}</h2></div><button type="button" onClick={() => setOrderForm(null)}><X size={18} /></button></div><label>Client<select required value={orderForm.clientId} onChange={event => setOrderForm({ ...orderForm, clientId: event.target.value })}><option value="">Select a client</option>{clients.map(client => <option key={client.id} value={client.id}>{client.client_name}</option>)}</select></label><label>What does the client need?<input autoFocus required value={orderForm.requirement} onChange={event => setOrderForm({ ...orderForm, requirement: event.target.value })} placeholder="e.g. 500 sliding windows, quotation, repeat order" /></label><div className="form-two-col"><label>Quantity / scope<input value={orderForm.quantity} onChange={event => setOrderForm({ ...orderForm, quantity: event.target.value })} placeholder="e.g. 500 nos" /></label><label>Needed by<input type="date" value={orderForm.neededBy} onChange={event => setOrderForm({ ...orderForm, neededBy: event.target.value })} /></label></div><label>Notes<textarea rows="3" value={orderForm.notes} onChange={event => setOrderForm({ ...orderForm, notes: event.target.value })} placeholder="Delivery details, pricing notes, or next action" /></label><div className="modal-actions"><button type="button" className="ops-secondary" onClick={() => setOrderForm(null)}>Cancel</button><button className="ops-primary"><Check size={15} /> Save requirement</button></div></form></div>}
  </>;
}

function Stat({ icon, label, value, hint, tone }) { return <div className={`ops-stat ${tone}`}><div className="stat-icon">{icon}</div><div className="stat-copy"><span>{label}</span><strong>{value}</strong>{hint && <small>{hint}</small>}</div></div>; }
function Cycle({ color, title, text }) { return <div className="cycle"><i className={color} /><div><strong>{title}</strong><small>{text}</small></div></div>; }
function Empty({ icon, title, text, onClick, compact }) { return <div className={`empty ${compact ? 'compact' : ''}`}>{icon}<strong>{title}</strong>{text && <span>{text}</span>}{onClick && <button className="ops-secondary" onClick={onClick}><Plus size={15} /> Record one now</button>}</div>; }

const styles = `.ops-shell{display:flex;min-height:calc(100vh - 60px);background:#f7f9fc;color:#172033}.ops-main{flex:1;min-width:0;padding:36px 44px 48px}.ops-header{display:flex;justify-content:space-between;gap:28px;align-items:flex-start;margin-bottom:27px}.ops-eyebrow{display:flex;align-items:center;gap:7px;color:#74819b;font-size:10px;font-weight:800;letter-spacing:.1em}.ops-header h1{margin:10px 0 6px;font-size:29px;letter-spacing:-.7px}.ops-header p{margin:0;color:#8390a2;font-size:13px}.ops-actions{display:flex;gap:9px}.ops-primary,.ops-secondary,.ops-icon{display:inline-flex;align-items:center;justify-content:center;gap:7px;border-radius:8px;border:1px solid #dce5e8;padding:10px 13px;background:#fff;color:#4b596e;font-weight:700;font-size:12px;cursor:pointer}.ops-primary{background:#087d73;border-color:#087d73;color:#fff}.ops-icon{width:36px;height:36px;padding:0}.ops-notice{display:flex;justify-content:space-between;padding:10px 13px;margin-bottom:16px;border-radius:8px;background:#e7f7f3;color:#087d73;font-size:12px}.ops-notice button,.modal-head button{border:0;background:transparent;color:inherit;cursor:pointer}.ops-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:18px}.ops-stat{padding:15px 17px;border:1px solid #e6ebef;border-radius:12px;background:#fff;display:grid;grid-template-columns:32px 1fr;column-gap:10px}.ops-stat .stat-icon{grid-row:span 3;width:30px;height:30px;border-radius:8px;display:grid;place-items:center}.ops-stat span{color:#8994a5;font-size:10px}.ops-stat strong{margin-top:3px;font-size:20px;white-space:nowrap}.ops-stat small{margin-top:4px;color:#9ba5b3;font-size:9px}.ops-stat.teal .stat-icon{color:#087d73;background:#e5f5f1}.ops-stat.red .stat-icon{color:#c65353;background:#ffebeb}.ops-stat.orange .stat-icon{color:#c97818;background:#fff1dd}.ops-stat.green .stat-icon{color:#0e9065;background:#e7f7ed}.ops-grid{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(370px,.85fr);gap:16px}.ops-card{border:1px solid #e5eaef;border-radius:14px;background:#fff;padding:20px;min-height:485px}.card-head,.due-toolbar,.ops-footer,.ops-footer>div{display:flex;align-items:center;justify-content:space-between;gap:10px}.card-head{align-items:flex-start}.card-head span,.modal-head span{color:#9aa5b5;font-size:9px;font-weight:800;letter-spacing:.09em}.card-head h2{margin:5px 0 0;font-size:17px}.head-icon{color:#087d73}.ops-toolbar{display:flex;gap:9px;margin:18px 0 11px}.ops-search{display:flex;align-items:center;gap:8px;flex:1;padding:0 11px;height:38px;border:1px solid #e0e7eb;border-radius:8px;color:#9aa5b5}.ops-search input{width:100%;border:0;outline:0;font-size:12px}.ops-toolbar select,.due-toolbar select,.row-meta select{height:38px;padding:0 9px;border:1px solid #e0e7eb;border-radius:7px;background:#fff;color:#5d6b7e;font-size:11px}.requirement-row,.payment-row{display:flex;align-items:center;gap:11px;padding:13px 3px;border-bottom:1px solid #eef1f4}.row-icon,.payment-badge{display:grid;place-items:center;width:31px;height:31px;border-radius:8px;color:#087d73;background:#e5f5f1;flex-shrink:0}.row-copy{min-width:0;flex:1}.row-copy strong,.row-copy span,.row-copy small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.row-copy strong{color:#273142;font-size:12px}.row-copy span{margin-top:3px;color:#7f8b9d;font-size:10px}.row-copy small{margin-top:4px;color:#a1aab7;font-size:9px}.row-meta{display:flex;align-items:flex-end;flex-direction:column;gap:6px}.row-meta>span{color:#9aa5b5;font-size:9px;white-space:nowrap}.row-meta select{height:27px;font-size:10px}.cycle-guide{display:grid;grid-template-columns:repeat(3,1fr);gap:5px;margin:20px 0 18px;padding:13px 11px;background:#f7f9fa;border-radius:10px}.cycle{display:flex;gap:7px;align-items:flex-start}.cycle i{width:8px;height:8px;border-radius:50%;margin-top:3px;flex-shrink:0}.cycle i.green{background:#39aa83}.cycle i.orange{background:#ed9b35}.cycle i.red{background:#db5e5e}.cycle strong,.cycle small{display:block}.cycle strong{font-size:10px;color:#4e5b6e}.cycle small{margin-top:3px;color:#9aa5b5;font-size:8px}.due-toolbar{margin-bottom:8px}.due-toolbar strong{color:#4e5b6e;font-size:11px}.due-toolbar select{height:31px;max-width:180px}.payment-badge.priority{color:#c97818;background:#fff1dd}.payment-badge.overdue{color:#c65353;background:#ffebeb}.payment-badge.upcoming{color:#0e9065;background:#e7f7ed}.payment-value{text-align:right}.payment-value strong,.payment-value span{display:block}.payment-value strong{color:#334155;font-size:11px}.payment-value span{margin-top:3px;font-size:9px}.payment-value span.priority{color:#c97818}.payment-value span.overdue{color:#c65353}.payment-value span.upcoming{color:#0e9065}.empty{display:grid;place-items:center;gap:7px;min-height:320px;color:#98a3b2;text-align:center;font-size:11px}.empty strong{color:#64748b;font-size:13px}.empty span{max-width:245px;line-height:1.5}.empty.compact{min-height:220px}.ops-footer{margin-top:16px;padding:15px 18px;border:1px solid #e5eaef;border-radius:12px;background:#fff}.ops-footer>div{justify-content:flex-start}.ops-footer>div>svg{color:#7155c7}.ops-footer strong,.ops-footer span{display:block}.ops-footer strong{color:#334155;font-size:12px}.ops-footer span{margin-top:3px;color:#9aa5b5;font-size:10px}.modal-backdrop{position:fixed;inset:0;z-index:20;display:grid;place-items:center;padding:20px;background:rgba(15,23,42,.35)}.ops-modal{width:min(500px,100%);padding:23px;border-radius:14px;background:#fff;box-shadow:0 20px 55px rgba(15,23,42,.18)}.modal-head{display:flex;justify-content:space-between;margin-bottom:19px}.modal-head h2{margin:5px 0 0;font-size:20px}.ops-modal label{display:grid;gap:7px;margin-top:14px;color:#64748b;font-size:11px;font-weight:700}.ops-modal input,.ops-modal select,.ops-modal textarea{width:100%;padding:10px 11px;border:1px solid #dce4e8;border-radius:7px;outline:0;font:inherit;font-size:12px;color:#172033;background:#fff;resize:vertical}.form-two-col{display:grid;grid-template-columns:1fr 1fr;gap:11px}.modal-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:21px}@media(max-width:1080px){.ops-main{padding:28px 22px}.ops-grid{grid-template-columns:1fr}}@media(max-width:750px){.ops-header{flex-direction:column}.ops-actions{width:100%}.ops-actions .ops-primary{flex:1}.ops-stats{grid-template-columns:repeat(2,1fr)}.cycle-guide{grid-template-columns:1fr}.ops-footer{align-items:flex-start;flex-direction:column}.ops-footer .ops-secondary{width:100%}}@media(max-width:480px){.ops-main{padding:22px 14px}.ops-stats{grid-template-columns:1fr}.ops-toolbar{flex-direction:column}.ops-toolbar select{width:100%}.requirement-row{align-items:flex-start}.row-meta{display:none}.form-two-col{grid-template-columns:1fr}}`;
const visibilityStyles = `.client-switcher{display:flex;align-items:center;gap:14px;margin:-5px 0 24px;padding:18px 20px;border:1px solid #d9e7e5;border-radius:16px;background:linear-gradient(110deg,#f1fbf8,#fff);box-shadow:0 8px 22px rgba(8,125,115,.06)}.switcher-icon{display:grid;place-items:center;width:44px;height:44px;border-radius:13px;background:#087d73;color:#fff;flex:0 0 44px}.client-switcher>div:nth-child(2){min-width:175px;flex:1}.client-switcher span{display:block;color:#82928f;font-size:9px;font-weight:800;letter-spacing:.12em}.client-switcher strong{display:block;margin-top:4px;color:#163f3c;font-size:18px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.client-switcher select{min-width:250px;height:42px;padding:0 12px;border:1px solid #b9d7d3;border-radius:9px;background:#fff;color:#153f3b;font-size:13px;font-weight:700}.client-switcher small{margin-left:auto;color:#77908c;font-size:11px;white-space:nowrap}.ops-stat{min-height:116px;padding:19px 20px;display:flex;align-items:flex-start;gap:13px;min-width:0}.ops-stat .stat-icon{width:40px;height:40px;border-radius:12px;flex:0 0 40px}.ops-stat-copy,.stat-copy{display:grid;min-width:0;gap:3px}.ops-stat .stat-copy span,.ops-stat .stat-copy strong,.ops-stat .stat-copy small{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ops-stat strong{font-size:24px;letter-spacing:-.4px}.ops-stat span{font-size:10px;font-weight:800;letter-spacing:.03em}.ops-stat.red{border:2px solid #efb2b2;background:linear-gradient(135deg,#fff,#fff5f5);box-shadow:0 12px 26px rgba(198,83,83,.12)}.ops-stat.red strong{color:#b73c3c}.ops-stat.red .stat-icon{width:44px;height:44px;flex-basis:44px}.ops-card{min-height:540px;padding:25px;border-radius:18px;box-shadow:0 10px 30px rgba(29,48,61,.04)}.card-head h2{font-size:21px;letter-spacing:-.3px}.card-head span{font-size:10px}.ops-search{height:46px}.ops-search input{font-size:13px;min-width:0}.ops-toolbar select,.due-toolbar select{height:46px;font-size:12px}.payment-card.overdue-focus{border:2px solid #e5a0a0;box-shadow:0 14px 32px rgba(198,83,83,.13)}.payment-card.overdue-focus .card-head h2{color:#b73c3c}.cycle-guide{padding:16px 14px}.cycle strong{font-size:11px}.cycle small{font-size:9px}.payment-row,.requirement-row{padding:17px 4px;gap:14px;min-width:0}.row-icon,.payment-badge{width:40px;height:40px;border-radius:12px;flex:0 0 40px}.row-copy strong{font-size:14px}.row-copy span{font-size:11px}.row-copy small{font-size:10px}.payment-value{flex:0 0 auto}.payment-value strong{font-size:14px}.payment-value span{font-size:10px}.ops-footer{padding:18px 20px}.ops-footer strong{font-size:13px}.ops-footer span{font-size:11px}@media(max-width:750px){.client-switcher{align-items:flex-start;flex-wrap:wrap}.client-switcher select{order:3;width:100%;min-width:0}.client-switcher small{margin-left:58px;margin-top:-24px}.ops-stat{min-height:105px}.ops-card{padding:19px}.card-head{flex-wrap:wrap}.card-head .ops-secondary{width:100%}.payment-row,.requirement-row{align-items:flex-start}.payment-value{margin-left:auto}.row-meta{max-width:120px}.row-meta select{max-width:120px}}@media(max-width:480px){.ops-stat{padding:16px}.ops-stat strong{font-size:20px}.row-meta{display:none}.payment-value strong{font-size:12px}.payment-value span{font-size:9px}}`;
const orderStyles = `.generate-order{display:inline-flex;align-items:center;gap:5px;padding:6px 8px;border:1px solid #a9d9d1;border-radius:7px;background:#e8f8f4;color:#087d73;font-size:10px;font-weight:800;cursor:pointer;white-space:nowrap}.generate-order:hover{background:#d3f1eb}.delete-order{display:grid;place-items:center;width:27px;height:27px;padding:0;border:1px solid #f0d5d5;border-radius:7px;background:#fff7f7;color:#c65353;cursor:pointer}.delete-order:hover{background:#ffe9e9;border-color:#e5a0a0}.client-focus{margin:0 0 18px;padding:23px;border:1px solid #cfe4e1;border-radius:18px;background:linear-gradient(135deg,#f5fcfa,#fff);box-shadow:0 12px 32px rgba(8,125,115,.08)}.client-focus-head{display:flex;align-items:center;justify-content:space-between;gap:18px}.client-identity{display:flex;align-items:center;gap:14px;min-width:0}.client-focus-avatar{display:grid;place-items:center;width:54px;height:54px;flex:0 0 54px;border-radius:16px;background:#087d73;color:#fff;font-size:22px;font-weight:800}.client-identity span,.detail-card-head span{color:#79908d;font-size:9px;font-weight:800;letter-spacing:.11em}.client-identity h2{margin:5px 0 4px;color:#153f3b;font-size:22px}.client-identity small{display:block;max-width:550px;overflow:hidden;color:#78908d;font-size:11px;text-overflow:ellipsis;white-space:nowrap}.followup-alert{display:flex;align-items:flex-start;gap:11px;margin-top:20px;padding:14px 16px;border-radius:12px}.followup-alert.needs-action{background:#fff0f0;color:#bd4444}.followup-alert.clear{background:#e9f8f0;color:#168059}.followup-alert strong,.followup-alert span{display:block}.followup-alert strong{font-size:13px}.followup-alert span{margin-top:4px;font-size:11px}.client-focus-metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;margin-top:20px;border:1px solid #e2eeeb;border-radius:11px;overflow:hidden;background:#e2eeeb}.client-focus-metrics>div{padding:13px 15px;background:#fff}.client-focus-metrics span,.client-focus-metrics strong{display:block}.client-focus-metrics span{color:#8a9b9a;font-size:10px}.client-focus-metrics strong{margin-top:5px;color:#194b46;font-size:18px}.client-detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:18px}.detail-card{padding:20px;border:1px solid #e5eaef;border-radius:15px;background:#fff;min-height:230px}.detail-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:13px}.detail-card-head h3{margin:5px 0 0;color:#273142;font-size:16px}.detail-card-head>strong{color:#087d73;font-size:11px}.invoice-list,.item-list{display:grid}.invoice-summary-row,.item-summary-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 2px;border-bottom:1px solid #eef1f4}.invoice-summary-row>div:last-child{text-align:right}.invoice-summary-row strong,.invoice-summary-row span,.item-summary-row strong,.item-summary-row span{display:block}.invoice-summary-row strong,.item-summary-row strong{color:#273142;font-size:12px}.invoice-summary-row span,.item-summary-row span{margin-top:4px;color:#84919f;font-size:10px}.paid-text{color:#168059!important}.pending-text{color:#bd6d1d!important}.item-summary-row>strong{color:#087d73}.detail-empty{display:grid;place-items:center;min-height:145px;color:#94a1ae;font-size:11px;text-align:center}@media(max-width:750px){.client-focus-head{align-items:flex-start;flex-direction:column}.client-focus-head .ops-secondary{width:100%}.client-focus-metrics{grid-template-columns:repeat(2,1fr)}.client-detail-grid{grid-template-columns:1fr}}@media(max-width:480px){.client-focus{padding:17px}.client-identity h2{font-size:18px}.client-identity small{max-width:230px}.client-focus-metrics strong{font-size:15px}}`;
const detailStyles = `.client-detail-grid{display:block;margin-bottom:18px}.combined-detail-card{min-height:0}.activity-table{border:1px solid #e7edf0;border-radius:11px;overflow:hidden}.activity-table-head,.activity-row{display:grid;grid-template-columns:minmax(150px,.8fr) minmax(220px,1.5fr) minmax(125px,.65fr);gap:16px;align-items:center}.activity-table-head{padding:10px 14px;background:#f7fafb;color:#8a98a5;font-size:9px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}.activity-row{padding:15px 14px;border-top:1px solid #eef1f4}.activity-bill strong,.activity-bill span,.activity-items span,.activity-items small,.activity-amount strong,.activity-amount span{display:block}.activity-bill strong{color:#273142;font-size:13px}.activity-bill span{margin-top:4px;color:#8794a2;font-size:10px}.activity-items{display:flex;flex-wrap:wrap;gap:6px}.activity-items span{padding:5px 8px;border-radius:6px;background:#f0f7f6;color:#35625d;font-size:10px}.activity-items span b{color:#087d73}.activity-items small{width:100%;color:#8b98a5;font-size:9px}.activity-items .muted-item{padding:0;background:transparent;color:#9aa5b2}.activity-amount{text-align:right}.activity-amount strong{color:#273142;font-size:13px}.activity-amount span{margin-top:4px;font-size:10px}.paid-text{color:#168059!important}.pending-text{color:#bd6d1d!important}@media(max-width:700px){.activity-table-head{display:none}.activity-row{grid-template-columns:1fr auto;gap:10px}.activity-items{grid-column:1 / -1;grid-row:2}.activity-amount{grid-column:2;grid-row:1}.activity-bill{grid-column:1;grid-row:1}}`;
const layoutStyles = `.ops-main{position:relative}.activity-table{max-height:520px;overflow:auto}.activity-table-head{position:sticky;top:0;z-index:1}@media(max-width:480px){.requirement-row{display:grid;grid-template-columns:40px minmax(0,1fr);gap:8px}.requirement-row>.row-icon{grid-column:1;grid-row:1}.requirement-row>.row-copy{grid-column:2;grid-row:1}.requirement-row>.row-meta{display:flex;grid-column:1/-1;flex-direction:row;align-items:center;flex-wrap:wrap;gap:8px;width:100%;max-width:none}.row-meta select{flex:1 1 110px;max-width:none}.row-meta .generate-order{flex:1 1 130px;justify-content:center;min-height:36px}.row-meta .delete-order{margin-left:auto;width:36px;height:36px}.ops-header h1{font-size:25px}.client-switcher{gap:10px}.client-switcher>div:nth-child(2){min-width:0}.client-switcher strong{font-size:16px}.ops-stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.ops-stat{min-height:100px;padding:12px;gap:8px}.ops-stat .stat-icon{width:32px;height:32px;flex-basis:32px}.ops-stat strong{font-size:16px}.ops-stat small{font-size:9px;white-space:normal!important}.ops-card{min-height:0;padding:16px}.ops-footer{padding:15px}.ops-modal{padding:18px}.modal-actions{position:sticky;bottom:-18px;padding:12px 0 0;background:#fff}.modal-actions button{min-height:42px;flex:1}}`;
