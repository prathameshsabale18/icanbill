import React, { useState } from 'react';
import { BadgeCheck, CalendarDays, Clock3, CreditCard, KeyRound } from 'lucide-react';
import { SUBSCRIPTION_PLANS } from '../data/subscriptionPlans';
import WorkspaceSidebar from './WorkspaceSidebar';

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

  const submitCode = async event => {
    event.preventDefault();
    const redeemed = await onRedeemCode(code);
    if (redeemed) setCode('');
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
      </main>
    </div>
  );
}
