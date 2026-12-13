import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, BriefcaseBusiness, Plus, RefreshCw } from 'lucide-react';
import { localData } from '../localDataClient';
import { getInvoiceBalances, summarizeClientMoney } from '../utils/clientMoney';
import WorkspaceSidebar from './WorkspaceSidebar';

const money = value => `₹${Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const nextId = rows => rows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
const today = () => new Date().toISOString().slice(0, 10);
const blankProject = { client_id: '', name: '', agreed_value: '', status: 'Active', invoice_id: '' };
const blankExpense = { client_id: '', project_id: '', amount: '', category: '', date: today(), note: '' };
const blankPayment = { client_id: '', project_id: '', invoice_id: '', amount: '', method: 'Bank transfer', date: today(), reference: '' };

export default function ClientMoneyDashboard({ onNavigate, workspaceMode }) {
  const [data, setData] = useState({ clients: [], invoices: [], projects: [], payments: [], payment_allocations: [], expenses: [] });
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [projectForm, setProjectForm] = useState(blankProject);
  const [expenseForm, setExpenseForm] = useState(blankExpense);
  const [paymentForm, setPaymentForm] = useState(blankPayment);

  const refresh = async () => {
    setLoading(true);
    try {
      const names = Object.keys(data);
      const results = await Promise.all(names.map(name => localData.from(name).select('*')));
      const failure = results.find(result => result.error);
      if (failure) throw new Error(failure.error.message);
      setData(Object.fromEntries(names.map((name, index) => [name, results[index].data || []])));
    } catch (error) { setNotice(`Could not load client finances: ${error.message}`); }
    finally { setLoading(false); }
  };
  useEffect(() => { refresh(); }, []);

  const balances = useMemo(() => getInvoiceBalances(data.invoices, data.payment_allocations), [data.invoices, data.payment_allocations]);
  const totals = useMemo(() => ({
    invoiced: balances.reduce((sum, invoice) => sum + invoice.total, 0),
    received: balances.reduce((sum, invoice) => sum + invoice.paid, 0),
    outstanding: balances.reduce((sum, invoice) => sum + invoice.outstanding, 0),
    expenses: data.expenses.reduce((sum, expense) => sum + (Number(expense.amount) || 0), 0),
  }), [balances, data.expenses]);
  const projectRows = useMemo(() => data.projects.map(project => {
    const client = data.clients.find(row => String(row.id) === String(project.client_id));
    const projectInvoices = balances.filter(invoice => String(invoice.project_id || '') === String(project.id));
    return { ...project, client, invoiced: projectInvoices.reduce((sum, row) => sum + row.total, 0), received: projectInvoices.reduce((sum, row) => sum + row.paid, 0), pending: projectInvoices.reduce((sum, row) => sum + row.outstanding, 0) };
  }), [data.projects, data.clients, balances]);
  const clientInvoices = clientId => {
    if (!clientId) return data.invoices;
    const client = data.clients.find(row => String(row.id) === String(clientId));
    return data.invoices.filter(invoice =>
      String(invoice.client_id || '') === String(clientId) ||
      String(invoice.client_name || '').trim().toLowerCase() === String(client?.client_name || '').trim().toLowerCase()
    );
  };
  const invoicesForClient = clientInvoices(paymentForm.client_id);

  const saveProject = async event => {
    event.preventDefault();
    const value = Number(projectForm.agreed_value);
    if (!projectForm.client_id || !projectForm.name.trim() || !Number.isFinite(value) || value < 0) return setNotice('Choose a client, project name, and valid agreed value.');
    const now = new Date().toISOString();
    const result = await localData.atomic(db => {
      const id = nextId(db.projects);
      db.projects.push({ ...projectForm, id, client_id: projectForm.client_id, agreed_value: value, name: projectForm.name.trim(), created_at: now, updated_at: now });
      const invoice = db.invoices.find(row => String(row.id) === String(projectForm.invoice_id));
      if (invoice) { invoice.project_id = id; invoice.updated_at = now; }
    });
    if (result.error) return setNotice(result.error.message);
    setProjectForm(blankProject); setNotice('Project created.'); await refresh();
  };

  const saveExpense = async event => {
    event.preventDefault();
    const amount = Number(expenseForm.amount);
    if (!Number.isFinite(amount) || amount <= 0 || !expenseForm.category.trim()) return setNotice('Enter a valid expense amount and category.');
    const result = await localData.from('expenses').insert({ ...expenseForm, id: nextId(data.expenses), amount, created_at: new Date().toISOString() });
    if (result.error) return setNotice(result.error.message);
    setExpenseForm(blankExpense); setNotice('Expense recorded.'); await refresh();
  };

  const savePayment = async event => {
    event.preventDefault();
    const amount = Number(paymentForm.amount);
    const invoice = balances.find(row => String(row.id) === String(paymentForm.invoice_id));
    if (!invoice || !Number.isFinite(amount) || amount <= 0 || amount > invoice.outstanding) return setNotice('Choose an invoice and enter an amount up to its current balance.');
    const now = new Date().toISOString();
    const result = await localData.atomic(db => {
      const current = db.invoices.find(row => String(row.id) === String(invoice.id));
      const allocations = db.payment_allocations.filter(row => String(row.invoice_id) === String(invoice.id));
      const invoiceTotal = invoice.total;
      const allocatedPaid = allocations.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
      const existingPaid = Math.min(invoiceTotal, Math.max(allocatedPaid, Number(current.amount_paid) || 0,
        ['paid', 'successful'].includes(String(current.status || '').toLowerCase()) ? invoiceTotal : 0));
      if (amount > invoiceTotal - existingPaid + 0.0001) throw new Error('The invoice balance changed. Refresh and try again.');
      const paymentId = nextId(db.payments);
      const paidAt = new Date(`${paymentForm.date}T12:00:00`).toISOString();
      const projectId = paymentForm.project_id || current.project_id || null;
      db.payments.push({ id: paymentId, invoice_id: current.id, client_id: paymentForm.client_id || current.client_id || null, project_id: projectId, amount, method: paymentForm.method, reference: paymentForm.reference.trim(), paid_at: paidAt, created_at: now, updated_at: now });
      db.payment_allocations.push({ id: nextId(db.payment_allocations), payment_id: paymentId, invoice_id: current.id, project_id: projectId, amount, allocated_at: paidAt, created_at: now, updated_at: now });
      const paid = existingPaid + amount;
      if (projectId) current.project_id = projectId;
      current.amount_paid = paid;
      current.status = paid >= invoiceTotal - 0.01 ? 'Paid' : 'Partially Paid';
      current.updated_at = now;
    });
    if (result.error) return setNotice(result.error.message);
    setPaymentForm(blankPayment); setNotice('Payment recorded and invoice balance updated.'); await refresh();
  };

  return <div className="client-money-shell">
    <WorkspaceSidebar activeView="projects" onNavigate={onNavigate} workspaceMode={workspaceMode} />
    <main className="client-money-main">
      <header className="client-money-header"><div><span>CLIENTS / PROJECTS / CASHFLOW</span><h1>Client & payment management</h1><p>Projects, invoices, collections, and expenses in one workspace.</p></div><button type="button" onClick={refresh}><RefreshCw size={15} /> Refresh</button></header>
      {notice && <div className="client-money-notice" role="status">{notice}</div>}
      <section className="client-money-metrics">
        <Metric label="Clients" value={data.clients.length} /><Metric label="Active projects" value={data.projects.filter(row => row.status === 'Active').length} />
        <Metric label="Invoiced" value={money(totals.invoiced)} /><Metric label="Received" value={money(totals.received)} />
        <Metric label="Outstanding" value={money(totals.outstanding)} /><Metric label="Expenses" value={money(totals.expenses)} />
      </section>
      <div className="client-money-grid">
        <section className="client-money-card"><h2><BriefcaseBusiness size={17} /> Create a project</h2><form onSubmit={saveProject}>
          <label>Client<select required value={projectForm.client_id} onChange={e => setProjectForm({ ...projectForm, client_id: e.target.value })}><option value="">Choose client</option>{data.clients.map(client => <option key={client.id} value={client.id}>{client.client_name}</option>)}</select></label>
          <label>Project name<input required value={projectForm.name} onChange={e => setProjectForm({ ...projectForm, name: e.target.value })} placeholder="Website redesign" /></label>
          <label>Link existing invoice (optional)<select value={projectForm.invoice_id} onChange={e => setProjectForm({ ...projectForm, invoice_id: e.target.value })}><option value="">No invoice yet</option>{clientInvoices(projectForm.client_id).map(invoice => <option key={invoice.id} value={invoice.id}>{invoice.invoice_no || `#${invoice.id}`} · {invoice.client_name} · {money(invoice.grand_total ?? invoice.amount)}</option>)}</select></label>
          <div className="client-money-form-row"><label>Agreed value<input required min="0" step="0.01" type="number" value={projectForm.agreed_value} onChange={e => setProjectForm({ ...projectForm, agreed_value: e.target.value })} /></label><label>Status<select value={projectForm.status} onChange={e => setProjectForm({ ...projectForm, status: e.target.value })}><option>Active</option><option>On hold</option><option>Completed</option><option>Cancelled</option></select></label></div>
          <button className="client-money-primary"><Plus size={14} /> Add project</button></form></section>
        <section className="client-money-card"><h2><ArrowDownLeft size={17} /> Record incoming payment</h2><form onSubmit={savePayment}>
          <label>Client<select value={paymentForm.client_id} onChange={e => setPaymentForm({ ...paymentForm, client_id: e.target.value, invoice_id: '', project_id: '' })}><option value="">Choose client</option>{data.clients.map(client => <option key={client.id} value={client.id}>{client.client_name}</option>)}</select></label>
          <label>Invoice<select required value={paymentForm.invoice_id} onChange={e => { const invoice = balances.find(row => String(row.id) === e.target.value); setPaymentForm({ ...paymentForm, invoice_id: e.target.value, client_id: paymentForm.client_id || String(invoice?.client_id || ''), project_id: String(invoice?.project_id || paymentForm.project_id) }); }}><option value="">Choose invoice</option>{invoicesForClient.filter(invoice => invoice.outstanding > 0).map(invoice => <option key={invoice.id} value={invoice.id}>{invoice.invoice_no || `#${invoice.id}`} · {invoice.client_name} · due {money(invoice.outstanding)}</option>)}</select></label>
          <label>Project (optional)<select value={paymentForm.project_id} onChange={e => setPaymentForm({ ...paymentForm, project_id: e.target.value })}><option value="">No project</option>{data.projects.filter(row => !paymentForm.client_id || String(row.client_id) === String(paymentForm.client_id)).map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
          <div className="client-money-form-row"><label>Amount<input required type="number" min="0.01" step="0.01" value={paymentForm.amount} onChange={e => setPaymentForm({ ...paymentForm, amount: e.target.value })} /></label><label>Date<input required type="date" value={paymentForm.date} onChange={e => setPaymentForm({ ...paymentForm, date: e.target.value })} /></label></div>
          <div className="client-money-form-row"><label>Method<select value={paymentForm.method} onChange={e => setPaymentForm({ ...paymentForm, method: e.target.value })}><option>Bank transfer</option><option>UPI</option><option>Cash</option><option>Card</option><option>Cheque</option><option>Other</option></select></label><label>Reference<input value={paymentForm.reference} onChange={e => setPaymentForm({ ...paymentForm, reference: e.target.value })} /></label></div>
          <button className="client-money-primary"><Plus size={14} /> Save payment</button></form></section>
        <section className="client-money-card"><h2><ArrowUpRight size={17} /> Track an expense</h2><form onSubmit={saveExpense}>
          <label>Client (optional)<select value={expenseForm.client_id} onChange={e => setExpenseForm({ ...expenseForm, client_id: e.target.value, project_id: '' })}><option value="">No client</option>{data.clients.map(client => <option key={client.id} value={client.id}>{client.client_name}</option>)}</select></label>
          <label>Project (optional)<select value={expenseForm.project_id} onChange={e => setExpenseForm({ ...expenseForm, project_id: e.target.value })}><option value="">No project</option>{data.projects.filter(row => !expenseForm.client_id || String(row.client_id) === String(expenseForm.client_id)).map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
          <div className="client-money-form-row"><label>Amount<input required type="number" min="0.01" step="0.01" value={expenseForm.amount} onChange={e => setExpenseForm({ ...expenseForm, amount: e.target.value })} /></label><label>Category<input required value={expenseForm.category} onChange={e => setExpenseForm({ ...expenseForm, category: e.target.value })} placeholder="Travel" /></label></div>
          <div className="client-money-form-row"><label>Date<input required type="date" value={expenseForm.date} onChange={e => setExpenseForm({ ...expenseForm, date: e.target.value })} /></label><label>Note<input value={expenseForm.note} onChange={e => setExpenseForm({ ...expenseForm, note: e.target.value })} /></label></div>
          <button className="client-money-primary"><Plus size={14} /> Save expense</button></form></section>
      </div>
      <section className="client-money-card client-money-list"><h2>Projects and balances</h2>{loading ? <p>Loading workspace data…</p> : projectRows.length ? <div className="client-money-table-wrap"><table><thead><tr><th>Project</th><th>Client</th><th>Status</th><th>Agreed</th><th>Invoiced</th><th>Received</th><th>Pending</th></tr></thead><tbody>{projectRows.map(project => <tr key={project.id}><td><strong>{project.name}</strong></td><td>{project.client?.client_name || 'Unknown client'}</td><td>{project.status}</td><td>{money(project.agreed_value)}</td><td>{money(project.invoiced)}</td><td>{money(project.received)}</td><td><strong>{money(project.pending)}</strong></td></tr>)}</tbody></table></div> : <p>No projects yet. Create the first project above.</p>}</section>
      <section className="client-money-card client-money-list"><h2>Client transaction history</h2>{data.clients.length ? <div className="client-money-table-wrap"><table><thead><tr><th>Client / transaction</th><th>Projects</th><th>Invoiced</th><th>Received</th><th>Outstanding</th></tr></thead><tbody>{data.clients.map(client => { const summary = summarizeClientMoney(client, data.invoices, data.payment_allocations); const projects = data.projects.filter(project => String(project.client_id) === String(client.id)); return <React.Fragment key={client.id}><tr><td><strong>{client.client_name}</strong></td><td>{projects.length}</td><td>{money(summary.invoiced)}</td><td>{money(summary.received)}</td><td>{money(summary.outstanding)}</td></tr>{summary.invoices.flatMap(invoice => { const invoiceAllocations = data.payment_allocations.filter(row => String(row.invoice_id) === String(invoice.id)); return [<tr key={`invoice-${invoice.id}`} className="client-money-subrow"><td>Invoice {invoice.invoice_no || `#${invoice.id}`} · {invoice.date || invoice.invoice_date || ''}</td><td>{projects.find(project => String(project.id) === String(invoice.project_id))?.name || '—'}</td><td>{money(invoice.total)}</td><td>{money(invoice.paid)}</td><td>{money(invoice.outstanding)}</td></tr>, ...invoiceAllocations.map(allocation => { const payment = data.payments.find(row => String(row.id) === String(allocation.payment_id)); return <tr key={`allocation-${allocation.id}`} className="client-money-subrow"><td>Payment · {payment?.paid_at ? new Date(payment.paid_at).toLocaleDateString() : allocation.allocated_at ? new Date(allocation.allocated_at).toLocaleDateString() : ''}{payment?.method ? ` · ${payment.method}` : ''}{payment?.reference ? ` · ${payment.reference}` : ''}</td><td>{projects.find(project => String(project.id) === String(allocation.project_id || payment?.project_id))?.name || '—'}</td><td>—</td><td>{money(allocation.amount)}</td><td>—</td></tr>; })]; })}</React.Fragment>; })}</tbody></table></div> : <p>No existing clients found.</p>}</section>
      <section className="client-money-card client-money-list"><h2>Expenses</h2>{data.expenses.length ? <div className="client-money-table-wrap"><table><thead><tr><th>Date</th><th>Category</th><th>Client</th><th>Project</th><th>Note</th><th>Amount</th></tr></thead><tbody>{data.expenses.slice().sort((a,b) => String(b.date).localeCompare(String(a.date))).map(row => <tr key={row.id}><td>{row.date}</td><td>{row.category}</td><td>{data.clients.find(client => String(client.id) === String(row.client_id))?.client_name || '—'}</td><td>{data.projects.find(project => String(project.id) === String(row.project_id))?.name || '—'}</td><td>{row.note || '—'}</td><td>{money(row.amount)}</td></tr>)}</tbody></table></div> : <p>No expenses recorded yet.</p>}</section>
    </main>
    <style>{styles}</style>
    <style>{responsiveStyles}</style>
  </div>;
}

function Metric({ label, value }) { return <article><span>{label}</span><strong>{value}</strong></article>; }
const styles = `.client-money-shell{display:flex;min-height:calc(100vh - 68px);background:#f3f3f4;color:#1a1a1e}.client-money-main{flex:1;min-width:0;padding:30px 34px 50px}.client-money-header{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:20px}.client-money-header span{font-size:10px;font-weight:800;letter-spacing:1px;color:#305cff}.client-money-header h1{margin:7px 0;color:#1a1a1e;font-size:27px}.client-money-header p{margin:0;color:#7b8795;font-size:13px}.client-money-header button,.client-money-primary{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:36px;padding:0 12px;border:1px solid #dfe7ea;border-radius:8px;background:white;color:#405366;font-size:11px;font-weight:700;cursor:pointer}.client-money-primary{border-color:#305cff;background:#305cff;color:white}.client-money-notice{margin-bottom:14px;padding:10px 13px;border-radius:8px;background:#effaf7;color:#305cff;font-size:12px}.client-money-metrics{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;margin-bottom:14px}.client-money-metrics article,.client-money-card{padding:16px;border:1px solid #e6eaed;border-radius:12px;background:white;box-shadow:0 7px 22px #25354a08}.client-money-metrics article span{display:block;color:#8390a0;font-size:10px}.client-money-metrics article strong{display:block;margin-top:8px;color:#1a1a1e;font-size:18px}.client-money-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;align-items:start}.client-money-card h2{display:flex;align-items:center;gap:7px;margin:0 0 14px;color:#314357;font-size:14px}.client-money-card h2 svg{color:#305cff}.client-money-card form{display:grid;gap:10px}.client-money-card label{display:grid;gap:5px;color:#687687;font-size:10px;font-weight:700}.client-money-card input,.client-money-card select{width:100%;min-width:0;min-height:34px;padding:7px 8px;border:1px solid #dde5e8;border-radius:7px;background:#fff;color:#29394d;font:inherit;font-weight:400;box-sizing:border-box}.client-money-form-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}.client-money-list{margin-top:13px}.client-money-list p{color:#8390a0;font-size:12px}.client-money-table-wrap{overflow-x:auto}.client-money-table-wrap table{width:100%;border-collapse:collapse;text-align:left;font-size:11px}.client-money-table-wrap th{padding:9px;color:#8994a1;font-size:9px;text-transform:uppercase;white-space:nowrap}.client-money-table-wrap td{padding:10px 9px;border-top:1px solid #f0f2f4;color:#566578;white-space:nowrap}.client-money-table-wrap td strong{color:#1a1a1e}.client-money-subrow td:first-child{padding-left:23px;color:#7b8795}.client-money-subrow td:first-child:before{content:'↳ ';color:#a0adba}@media(max-width:1150px){.client-money-metrics{grid-template-columns:repeat(3,minmax(0,1fr))}.client-money-grid{grid-template-columns:1fr 1fr}.client-money-grid .client-money-card:last-child{grid-column:1/-1}}@media(max-width:720px){.client-money-main{padding:22px 15px}.client-money-header{align-items:flex-start;flex-direction:column}.client-money-grid{grid-template-columns:1fr}.client-money-grid .client-money-card:last-child{grid-column:auto}.client-money-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}`;

const responsiveStyles = `
.client-money-shell,.client-money-main{width:100%;min-width:0;box-sizing:border-box}
.client-money-main{overflow:hidden}
.client-money-metrics article,.client-money-card{min-width:0}
.client-money-grid>*{min-width:0}
.client-money-header>div{min-width:0}
.client-money-header h1{font-size:clamp(21px,2.2vw,27px);line-height:1.2}
.client-money-table-wrap{max-width:100%;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch}
.client-money-table-wrap table{min-width:690px}
.client-money-card form>button{width:100%}
@media(max-width:1150px){
  .client-money-main{padding:26px 24px 40px}
  .client-money-metrics{grid-template-columns:repeat(3,minmax(0,1fr))}
  .client-money-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .client-money-grid .client-money-card:last-child{grid-column:1/-1}
}
@media(max-width:860px){
  .client-money-shell{flex-direction:column}
  .client-money-main{padding:24px 22px 36px}
}
@media(max-width:640px){
  .client-money-main{padding:20px 15px 30px}
  .client-money-header{align-items:stretch;flex-direction:column;gap:12px}
  .client-money-header button{align-self:flex-start;min-height:40px}
  .client-money-header h1{max-width:18ch;font-size:23px}
  .client-money-header p{max-width:38ch;line-height:1.5}
  .client-money-metrics{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
  .client-money-metrics article{padding:13px}
  .client-money-metrics article strong{font-size:clamp(15px,4vw,19px);overflow-wrap:anywhere}
  .client-money-grid{grid-template-columns:minmax(0,1fr);gap:10px}
  .client-money-grid .client-money-card:last-child{grid-column:auto}
  .client-money-card{padding:14px;border-radius:10px}
  .client-money-form-row{grid-template-columns:minmax(0,1fr)}
  .client-money-card label{font-size:11px}
  .client-money-card input,.client-money-card select{min-height:40px;font-size:16px}
  .client-money-list{margin-top:10px}
  .client-money-list h2{line-height:1.3}
}
@media(max-width:380px){
  .client-money-main{padding-right:11px;padding-left:11px}
  .client-money-metrics article{padding:11px}
  .client-money-metrics article span{font-size:9px}
  .client-money-metrics article strong{font-size:15px}
  .client-money-card{padding:12px}
  .client-money-table-wrap table{min-width:620px}
}
`;
