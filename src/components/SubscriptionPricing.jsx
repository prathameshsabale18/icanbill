import React, { useState } from 'react';
import { SUBSCRIPTION_PLANS } from '../data/subscriptionPlans';
import './SubscriptionPricing.css';

function formatPrice(amount, currency) {
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: currency === 'INR' ? 0 : 2,
  }).format(amount);
}

function getLocationCurrency() {
  const locale = navigator.language || navigator.languages?.[0] || '';
  const isIndiaLocale = /(?:-|_)IN(?:-|_|$)/i.test(locale);
  const isIndiaTimezone = ['Asia/Kolkata', 'Asia/Calcutta'].includes(
    Intl.DateTimeFormat().resolvedOptions().timeZone
  );
  return isIndiaLocale || isIndiaTimezone ? 'INR' : 'USD';
}

export default function SubscriptionPricing({ onStartTrial, onSignIn }) {
  const [currency, setCurrency] = useState(getLocationCurrency);
  const [billingCycle, setBillingCycle] = useState('monthly');

  return (
    <main className="pricing-page">
      <header className="pricing-header">
        <span className="pricing-brand">ICANBILL</span>
        <button type="button" className="pricing-sign-in" onClick={onSignIn}>
          Sign in
        </button>
      </header>

      <section className="pricing-intro" aria-labelledby="pricing-title">
        <span className="pricing-eyebrow">BILLING THAT KEEPS WORK MOVING</span>
        <h1 id="pricing-title">Bring your invoices and client work together.</h1>
        <p>
          Create GST-ready invoices, organize customer work, and follow up on payments from one workspace.
          Compare plans and choose monthly or annual pricing.
        </p>
        <div className="pricing-currency" role="group" aria-label="Choose pricing currency">
          <button
            type="button"
            className={currency === 'INR' ? 'selected' : ''}
            aria-pressed={currency === 'INR'}
            onClick={() => setCurrency('INR')}
          >
            India · INR
          </button>
          <button
            type="button"
            className={currency === 'USD' ? 'selected' : ''}
            aria-pressed={currency === 'USD'}
            onClick={() => setCurrency('USD')}
          >
            International · USD
          </button>
        </div>
        <div className="pricing-cycle" role="group" aria-label="Choose billing cycle">
          <button
            type="button"
            className={billingCycle === 'monthly' ? 'selected' : ''}
            aria-pressed={billingCycle === 'monthly'}
            onClick={() => setBillingCycle('monthly')}
          >
            Monthly
          </button>
          <button
            type="button"
            className={billingCycle === 'annual' ? 'selected' : ''}
            aria-pressed={billingCycle === 'annual'}
            onClick={() => setBillingCycle('annual')}
          >
            Annual
          </button>
        </div>
      </section>

      <section className="pricing-table-wrap" aria-label="Subscription plans">
        <table className="pricing-table">
          <thead>
            <tr>
              <th scope="col">Plan</th>
              <th scope="col" className={billingCycle === 'monthly' ? 'selected-cycle' : ''}>Monthly</th>
              <th scope="col" className={billingCycle === 'annual' ? 'selected-cycle' : ''}>Annual</th>
              <th scope="col">Free trial</th>
              <th scope="col"><span className="pricing-visually-hidden">Get started</span></th>
            </tr>
          </thead>
          <tbody>
            {SUBSCRIPTION_PLANS.map(plan => (
              <tr key={plan.id}>
                <th scope="row">
                  <span className="pricing-plan-name">{plan.name}</span>
                  <span className="pricing-plan-description">
                    {plan.id === 'starter' && 'The essentials for independent businesses'}
                    {plan.id === 'professional' && 'More room for growing teams'}
                    {plan.id === 'business' && 'A broader toolkit for established operations'}
                  </span>
                </th>
                <td data-label="Monthly" className={billingCycle === 'monthly' ? 'selected-cycle' : ''}>
                  <strong>{formatPrice(plan[currency.toLowerCase()].monthly, currency)}</strong>
                  <span className="pricing-period">/ month</span>
                </td>
                <td data-label="Annual" className={billingCycle === 'annual' ? 'selected-cycle' : ''}>
                  <strong>{formatPrice(plan[currency.toLowerCase()].annual, currency)}</strong>
                  <span className="pricing-period">/ year</span>
                </td>
                <td data-label="Free trial"><span className="pricing-trial">7 days included</span></td>
                <td data-label="Get started">
                  <button
                    type="button"
                    className={plan.id === 'professional' ? 'pricing-cta featured' : 'pricing-cta'}
                    onClick={() => onStartTrial(plan.id, currency, billingCycle)}
                  >
                    Start 7-day free trial
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <p className="pricing-note">
        No payment is taken during the 7-day trial. Activate a paid plan later with a subscription code.
      </p>
    </main>
  );
}
