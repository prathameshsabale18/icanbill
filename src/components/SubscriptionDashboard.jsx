import React, { useEffect, useState } from 'react';
import { BadgeCheck, CalendarDays, Clock3, CreditCard, KeyRound, LoaderCircle } from 'lucide-react';
import { SUBSCRIPTION_PLANS } from '../data/subscriptionPlans';
import WorkspaceSidebar from './WorkspaceSidebar';
import { supabase } from '../supabaseClient';

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

function formatPrice(amount, currency) {
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: currency === 'INR' ? 0 : 2,
  }).format(amount);
}

export default function SubscriptionDashboard({
  subscription,
  onRedeemCode,
  error,
  submitting,
  onNavigate,
  workspaceMode,
}) {
  const [code, setCode] = useState('');
  const [now] = useState(() => Date.now());
  const [resources, setResources] = useState(null);
  const [creditBalance, setCreditBalance] = useState(null);
  const [creditHistory, setCreditHistory] = useState([]);
  const [resourceError, setResourceError] = useState('');
  const [checkoutPlan, setCheckoutPlan] = useState(subscription?.plan_code || 'starter');
  const [checkoutCycle, setCheckoutCycle] = useState('monthly');
  const [checkoutCurrency, setCheckoutCurrency] = useState(subscription?.currency || 'INR');
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');
  const trialing = subscription?.status === 'trialing';
  const active = Boolean(subscription?.active);
  const plan = SUBSCRIPTION_PLANS.find(item => item.id === subscription?.plan_code);
  const currency = subscription?.currency || 'INR';
  const billingCycle = subscription?.billing_cycle;
  const price = plan && billingCycle
    ? plan[currency.toLowerCase()]?.[billingCycle]
    : null;
  const daysRemaining = Math.max(0, Number(subscription?.days_remaining) || 0);
  const startTime = new Date(subscription?.starts_at || '').getTime();
  const endTime = new Date(subscription?.ends_at || '').getTime();
  const totalTime = endTime - startTime;
  const elapsedPercent = Number.isFinite(totalTime) && totalTime > 0
    ? Math.min(100, Math.max(0, ((now - startTime) / totalTime) * 100))
    : 0;
  const planName = plan?.name || 'Subscription plan';

  useEffect(() => {
    let mounted = true;
    Promise.all([
      supabase.rpc('get_business_resource_usage'),
      supabase.rpc('get_ai_credit_balance'),
      supabase.rpc('get_ai_credit_history', { p_limit: 20 }),
    ]).then(([resourceResult, creditResult, historyResult]) => {
      if (!mounted) return;
      const error = resourceResult.error || creditResult.error || historyResult.error;
      if (error) {
        setResourceError(error.message);
        return;
      }
      setResources(resourceResult.data);
      setCreditBalance(creditResult.data);
      setCreditHistory(Array.isArray(historyResult.data) ? historyResult.data : []);
    }).catch(loadError => {
      if (mounted) setResourceError(loadError.message || 'Could not load business usage.');
    });
    return () => { mounted = false; };
  }, [subscription?.plan_code, subscription?.ends_at]);

  const submitCode = async event => {
    event.preventDefault();
    const redeemed = await onRedeemCode(code);
    if (redeemed) setCode('');
  };

  const startCheckout = async event => {
    event.preventDefault();
    setCheckoutBusy(true);
    setCheckoutError('');
    try {
      const idempotencyKey = crypto.randomUUID();
      const { data, error: invokeError } = await supabase.functions.invoke('create-subscription-checkout', {
        body: { planCode: checkoutPlan, billingCycle: checkoutCycle, currency: checkoutCurrency, idempotencyKey },
      });
      if (invokeError) throw invokeError;
      if (!data?.checkoutUrl || !/^https:\/\//i.test(data.checkoutUrl)) throw new Error('The payment provider did not return a secure checkout link.');
      window.location.assign(data.checkoutUrl);
    } catch (checkoutFailure) {
      setCheckoutError(checkoutFailure.message || 'Could not start subscription checkout.');
      setCheckoutBusy(false);
    }
  };

  return (
    <div className="subscription-shell">
      <WorkspaceSidebar
        activeView="subscription"
        onNavigate={onNavigate}
        workspaceMode={workspaceMode}
      />
      <main className="subscription-main">
        <header className="subscription-header">
          <div className="subscription-eyebrow">ACCOUNT / SUBSCRIPTION</div>
          <h1>Subscription</h1>
          <p>Review your plan, trial status, and access dates.</p>
        </header>

        <section className={`subscription-overview${trialing ? ' trial' : ''}`} aria-labelledby="subscription-overview-title">
          <div className="subscription-overview-copy">
            <span className={`subscription-status${active ? ' active' : ' inactive'}`}>
              {active ? <BadgeCheck size={15} /> : <Clock3 size={15} />}
              {trialing ? 'Free trial' : active ? 'Active' : 'Expired'}
            </span>
            <h2 id="subscription-overview-title">
              {trialing
                ? `Your ${planName} trial is active`
                : active
                  ? 'Your subscription is active'
                  : 'Your subscription has ended'}
            </h2>
            <p>
              {trialing
                ? 'Your 7-day trial includes access to your iCanBill workspace.'
                : active
                  ? 'Your workspace is available until the date shown below.'
                  : 'Apply a subscription code to restore workspace access.'}
            </p>
            <div className="subscription-progress-label">
              <span>{trialing ? `${daysRemaining} trial days remaining` : 'Access end date'}</span>
              <strong>{formatDate(subscription?.ends_at)}</strong>
            </div>
            {trialing && (
              <div
                className="subscription-progress"
                role="progressbar"
                aria-label="Trial period elapsed"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(elapsedPercent)}
              >
                <span style={{ width: `${elapsedPercent}%` }} />
              </div>
            )}
          </div>
          <div className="subscription-plan-card">
            <div className="subscription-plan-icon"><CreditCard size={20} /></div>
            <span>YOUR PLAN</span>
            <strong>{planName}</strong>
            {price !== null && (
              <small>{formatPrice(price, currency)} / {billingCycle === 'annual' ? 'year' : 'month'}</small>
            )}
            {price === null && <small>Activated with a subscription code</small>}
          </div>
        </section>

        <section className="subscription-facts" aria-label="Subscription details">
          <div><CalendarDays size={18} /><span>Started</span><strong>{formatDate(subscription?.starts_at)}</strong></div>
          <div><Clock3 size={18} /><span>{trialing ? 'Trial ends' : 'Access through'}</span><strong>{formatDate(subscription?.ends_at)}</strong></div>
          <div><CreditCard size={18} /><span>Billing cycle</span><strong>{billingCycle ? `${billingCycle[0].toUpperCase()}${billingCycle.slice(1)}` : 'Activation code'}</strong></div>
          <div><BadgeCheck size={18} /><span>Currency</span><strong>{subscription?.currency || 'Set by activation code'}</strong></div>
        </section>

        <section aria-labelledby="resource-usage-title" style={resourceCardStyle}>
          <div>
            <h2 id="resource-usage-title" style={resourceHeadingStyle}>Business usage</h2>
            <p style={resourceCopyStyle}>Limits apply to this business only. Database storage is monitored separately at the Supabase project level.</p>
          </div>
          {resourceError && <p role="alert" style={{ color: '#b91c1c', fontSize: 13 }}>{resourceError}</p>}
          {resources && (
            <div style={resourceGridStyle}>
              <UsageMeter
                label="File storage"
                used={resources.file_storage_used_bytes}
                limit={resources.file_storage_limit_bytes}
                format={formatBytes}
              />
              <UsageMeter label="Business users" used={resources.user_count} limit={resources.user_limit} format={value => String(value)} />
              <div style={creditSummaryStyle}>
                <span>AI credits this month</span>
                <strong>{creditBalance?.included_remaining ?? '—'} included</strong>
                <small>{creditBalance?.purchased_remaining ?? 0} purchased credits available</small>
              </div>
            </div>
          )}
          {creditHistory.length > 0 && (
            <details style={{ marginTop: 16 }}>
              <summary style={{ color: '#087d73', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>Recent AI credit activity</summary>
              <ul style={{ display: 'grid', gap: 7, margin: '12px 0 0', padding: 0, listStyle: 'none' }}>
                {creditHistory.map(transaction => (
                  <li key={transaction.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, color: '#475569', fontSize: 12 }}>
                    <span>{transaction.type.replaceAll('_', ' ')}</span>
                    <span>{new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(transaction.created_at))}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>

        <section className="subscription-code-card" aria-labelledby="subscription-code-title">
          <div className="subscription-code-heading">
            <div className="subscription-code-icon"><KeyRound size={18} /></div>
            <div>
              <h2 id="subscription-code-title">Activate or renew</h2>
              <p>Have a subscription code? Enter it here to activate or extend access.</p>
            </div>
          </div>
          <form onSubmit={submitCode} className="subscription-code-form">
            <label htmlFor="subscription-code">Subscription code</label>
            <div>
              <input
                id="subscription-code"
                autoComplete="one-time-code"
                required
                value={code}
                onChange={event => setCode(event.target.value)}
                placeholder="Enter your code"
              />
              <button type="submit" disabled={submitting}>
                {submitting ? 'Applying…' : 'Apply code'}
              </button>
            </div>
            {error && <p className="subscription-error" role="alert">{error}</p>}
          </form>
        </section>

        <section className="subscription-code-card" aria-labelledby="subscription-checkout-title">
          <div className="subscription-code-heading">
            <div className="subscription-code-icon"><CreditCard size={18} /></div>
            <div>
              <h2 id="subscription-checkout-title">Subscribe or change plan</h2>
              <p>Secure hosted checkout is provided by Razorpay for India and Stripe internationally.</p>
            </div>
          </div>
          <form onSubmit={startCheckout} className="subscription-code-form">
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <label>Plan
                <select value={checkoutPlan} onChange={event => setCheckoutPlan(event.target.value)}>
                  {SUBSCRIPTION_PLANS.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label>Billing cycle
                <select value={checkoutCycle} onChange={event => setCheckoutCycle(event.target.value)}>
                  <option value="monthly">Monthly</option><option value="annual">Annual</option>
                </select>
              </label>
              <label>Region
                <select value={checkoutCurrency} onChange={event => setCheckoutCurrency(event.target.value)}>
                  <option value="INR">India (INR)</option><option value="USD">International (USD)</option>
                </select>
              </label>
              <button type="submit" disabled={checkoutBusy}>
                {checkoutBusy ? <><LoaderCircle size={14} className="spin" /> Opening checkout…</> : 'Continue to payment'}
              </button>
            </div>
            {checkoutError && <p className="subscription-error" role="alert">{checkoutError}</p>}
          </form>
        </section>
      </main>
    </div>
  );
}

function UsageMeter({ label, used, limit, format }) {
  const safeLimit = Math.max(1, Number(limit) || 1);
  const percentage = Math.min(100, Math.max(0, (Number(used || 0) / safeLimit) * 100));
  return (
    <div style={creditSummaryStyle}>
      <span>{label}</span>
      <strong>{format(used || 0)} / {format(limit || 0)}</strong>
      <div style={{ height: 6, borderRadius: 4, background: '#e7edf1', overflow: 'hidden' }}>
        <span style={{ display: 'block', height: '100%', width: `${percentage}%`, background: percentage >= 90 ? '#d97706' : '#087d73' }} />
      </div>
    </div>
  );
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const resourceCardStyle = { margin: '18px 0', padding: 22, border: '1px solid #e3e9ef', borderRadius: 14, background: '#fff' };
const resourceHeadingStyle = { margin: '0 0 5px', color: '#172033', fontSize: 18 };
const resourceCopyStyle = { margin: 0, color: '#788496', fontSize: 12, lineHeight: 1.5 };
const resourceGridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginTop: 16 };
const creditSummaryStyle = { display: 'grid', gap: 7, padding: 14, border: '1px solid #e3e9ef', borderRadius: 10, color: '#687486', fontSize: 12 };
