const jsonHeaders = { 'Content-Type': 'application/json' };

Deno.serve(async request => {
  if (request.method !== 'POST') return response({ error: 'Method not allowed.' }, 405);
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const resendKey = Deno.env.get('RESEND_API_KEY');
  const fromEmail = Deno.env.get('REMINDER_FROM_EMAIL');
  if (!serviceRoleKey || !supabaseUrl || !resendKey || !fromEmail) {
    return response({ error: 'Payment reminder sending is not configured.' }, 503);
  }
  if (request.headers.get('Authorization') !== `Bearer ${serviceRoleKey}`) {
    return response({ error: 'Unauthorized.' }, 401);
  }

  const startedAt = new Date();
  const today = startedAt.toISOString().slice(0, 10);
  try {
    const [invoiceRows, paymentRows, clientRows, reminderRows] = await Promise.all([
      getRows(supabaseUrl, serviceRoleKey, 'invoices?select=organization_id%2Cdata', 10000),
      getRows(supabaseUrl, serviceRoleKey, 'payments?select=organization_id%2Cdata', 20000),
      getRows(supabaseUrl, serviceRoleKey, 'clients?select=organization_id%2Cdata', 10000),
      getRows(supabaseUrl, serviceRoleKey, 'payment_reminder_log?select=id%2Corganization_id%2Cinvoice_id%2Cdue_date%2Creminder_key%2Cstatus', 40000),
    ]);
    const clientsByOrg = groupRows(clientRows);
    const paymentsByOrgInvoice = new Map<string, Record<string, any>[]>();
    for (const row of paymentRows) {
      const invoiceId = String(row.data?.invoice_id || '');
      const key = `${row.organization_id}:${invoiceId}`;
      paymentsByOrgInvoice.set(key, [...(paymentsByOrgInvoice.get(key) || []), row.data || {}]);
    }
    const knownReminders = new Set(reminderRows.map(row => `${row.organization_id}:${row.invoice_id}:${row.due_date}:${row.reminder_key}`));
    let sent = 0;
    let skipped = 0;
    let failed = 0;

    for (const row of invoiceRows) {
      const invoice = row.data || {};
      const invoiceId = String(invoice.id || '');
      if (!invoiceId || !invoice.invoice_no) { skipped += 1; continue; }
      const orgClients = clientsByOrg.get(row.organization_id) || [];
      const client = orgClients.find(candidate => (
        String(candidate.data?.id || '') === String(invoice.client_id || '')
        || (!invoice.client_id && normalized(candidate.data?.client_name) === normalized(invoice.client_name))
      ));
      const recipient = String(client?.data?.email || invoice.client_email || '').trim();
      if (!recipient || !recipient.includes('@')) { skipped += 1; continue; }
      const invoiceDate = toDateKey(invoice.date || invoice.invoice_date);
      if (!invoiceDate) { skipped += 1; continue; }
      const savedTerms = invoice.client_payment_terms_days ?? client?.data?.payment_terms_days;
      const terms = savedTerms === undefined || savedTerms === null || savedTerms === ''
        ? 30
        : Math.min(365, Math.max(0, Number(savedTerms) || 0));
      const dueDate = addDays(invoiceDate, terms);
      if (dueDate > today) { skipped += 1; continue; }
      const daysLate = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / 86400000);
      const reminderKey = daysLate === 0 ? 'due' : `overdue-week-${Math.floor(daysLate / 7)}`;
      const reminderIdentity = `${row.organization_id}:${invoiceId}:${dueDate}:${reminderKey}`;
      if (knownReminders.has(reminderIdentity)) { skipped += 1; continue; }

      const invoicePayments = paymentsByOrgInvoice.get(`${row.organization_id}:${invoiceId}`) || [];
      const paid = invoicePayments.length
        ? invoicePayments.reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0)
        : Number(invoice.amount_paid) || 0;
      const total = Number(invoice.grand_total ?? invoice.amount) || 0;
      const balance = Math.max(0, total - paid - (Number(invoice.tds_amount) || 0));
      if (balance <= 0) { skipped += 1; continue; }

      const reservation = await api(supabaseUrl, serviceRoleKey, 'payment_reminder_log', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          organization_id: row.organization_id,
          invoice_id: Number(invoiceId),
          invoice_no: String(invoice.invoice_no),
          due_date: dueDate,
          reminder_key: reminderKey,
          recipient,
          status: 'sending',
        }),
      });
      if (!reservation.ok) {
        if (reservation.status === 409) { skipped += 1; continue; }
        failed += 1;
        continue;
      }
      const reservationRows = await reservation.json().catch(() => []);
      const reservationId = reservationRows?.[0]?.id;
      if (!reservationId) { failed += 1; continue; }

      const clientName = String(client?.data?.client_name || invoice.client_name || 'there');
      const subject = daysLate > 0
        ? `Payment overdue: invoice ${invoice.invoice_no}`
        : `Payment due: invoice ${invoice.invoice_no}`;
      const message = `Hello ${clientName},\n\nThis is an automated reminder that invoice ${invoice.invoice_no} for INR ${balance.toFixed(2)} ${daysLate > 0 ? `is ${daysLate} days overdue` : `is due today (${dueDate})`}.\n\nPlease let us know once payment has been arranged. If you have already paid, please disregard this message.\n\nThank you.`;
      try {
        const mailResponse = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: fromEmail, to: [recipient], subject, text: message }),
        });
        if (!mailResponse.ok) throw new Error(`Email provider returned ${mailResponse.status}`);
        const update = await api(supabaseUrl, serviceRoleKey, `payment_reminder_log?id=eq.${reservationId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ status: 'sent', sent_at: new Date().toISOString() }),
        });
        if (!update.ok) throw new Error('Could not record the reminder delivery.');
        knownReminders.add(reminderIdentity);
        sent += 1;
      } catch (error) {
        await api(supabaseUrl, serviceRoleKey, `payment_reminder_log?id=eq.${reservationId}`, { method: 'DELETE' }).catch(() => null);
        console.error('Payment reminder delivery failed:', error instanceof Error ? error.message : 'unknown error');
        failed += 1;
      }
    }
    return response({ sent, skipped, failed, checked_at: startedAt.toISOString() }, failed ? 207 : 200);
  } catch (error) {
    console.error('Payment reminder run failed:', error instanceof Error ? error.message : 'unknown error');
    return response({ error: 'Could not process payment reminders.' }, 500);
  }
});

async function getRows(baseUrl: string, serviceKey: string, path: string, maxRows: number): Promise<any[]> {
  const rows: any[] = [];
  for (let offset = 0; offset < maxRows; offset += 1000) {
    const separator = path.includes('?') ? '&' : '?';
    const result = await api(baseUrl, serviceKey, `${path}${separator}limit=1000&offset=${offset}`);
    if (!result.ok) throw new Error(`Could not read ${path.split('?')[0]}.`);
    const page = await result.json() as { organization_id: string; data: Record<string, any> }[];
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows;
}

function api(baseUrl: string, serviceKey: string, path: string, init: RequestInit = {}) {
  const headers = new Headers({
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
  });
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return fetch(`${baseUrl}/rest/v1/${path}`, {
    ...init,
    headers,
  });
}

function groupRows(rows: { organization_id: string; data: Record<string, any> }[]) {
  const result = new Map<string, typeof rows>();
  for (const row of rows) result.set(row.organization_id, [...(result.get(row.organization_id) || []), row]);
  return result;
}

function normalized(value: unknown) { return String(value || '').trim().toLowerCase(); }

function toDateKey(value: unknown) {
  const raw = String(value || '').trim();
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dayFirst = raw.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  return dayFirst ? `${dayFirst[3]}-${dayFirst[2]}-${dayFirst[1]}` : '';
}

function addDays(dateKey: string, days: number) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function response(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders });
}
