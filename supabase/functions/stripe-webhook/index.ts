import {
  asProviderId,
  jsonResponse,
  parseOrderId,
  processVerifiedEvent,
  secureEquals,
  sha256Hex,
} from '../_shared/billingWebhook.ts';

Deno.serve(async request => {
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405);
  const secret = Deno.env.get('STRIPE_WEBHOOK_SECRET');
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY');
  if (!secret || !stripeSecret) return jsonResponse({ error: 'Stripe webhook is not configured.' }, 503);
  if (Number(request.headers.get('content-length') || 0) > 2_000_000) {
    return jsonResponse({ error: 'Webhook payload is too large.' }, 413);
  }

  try {
    const rawBody = await request.text();
    const signatureHeader = request.headers.get('Stripe-Signature') || '';
    if (!await verifyStripeSignature(rawBody, signatureHeader, secret)) {
      return jsonResponse({ error: 'Invalid Stripe signature.' }, 400);
    }
    const event = JSON.parse(rawBody);
    if (typeof event?.id !== 'string' || typeof event?.type !== 'string'
      || !event?.data?.object || typeof event.data.object !== 'object') {
      return jsonResponse({ error: 'Invalid Stripe event.' }, 400);
    }

    const object = event.data.object;
    const createdAt = typeof event.created === 'number'
      ? new Date(event.created * 1000).toISOString()
      : null;
    const digest = await sha256Hex(new TextEncoder().encode(rawBody));
    let billingEvent: Record<string, unknown> | null = null;

    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (object.mode !== 'subscription' || object.payment_status !== 'paid') {
        return jsonResponse({ received: true, ignored: true }, 200);
      }
      const subscriptionId = asProviderId(object.subscription);
      const subscription = subscriptionId ? await fetchStripeSubscription(stripeSecret, subscriptionId) : null;
      if (!subscription) throw new Error('The completed checkout has no provider subscription.');
      billingEvent = buildStripeBillingEvent({
        event,
        digest,
        createdAt,
        subscription,
        orderId: object.metadata?.order_id,
        amountMinor: object.amount_total,
        currency: object.currency,
        paymentId: asProviderId(object.payment_intent),
        status: 'active',
      });
    } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
      const subscriptionId = asProviderId(object.subscription)
        || asProviderId(object.parent?.subscription_details?.subscription);
      if (!subscriptionId) return jsonResponse({ received: true, ignored: true }, 200);
      const subscription = await fetchStripeSubscription(stripeSecret, subscriptionId);
      const orderId = subscription.metadata?.order_id || object.metadata?.order_id;
      billingEvent = buildStripeBillingEvent({
        event,
        digest,
        createdAt,
        subscription,
        orderId,
        amountMinor: event.type === 'invoice.paid' ? object.amount_paid : null,
        currency: object.currency,
        paymentId: event.type === 'invoice.paid'
          ? asProviderId(object.payment_intent) || object.id
          : null,
        status: event.type === 'invoice.paid' ? 'active' : 'past_due',
      });
    } else if (event.type === 'customer.subscription.deleted') {
      billingEvent = buildStripeBillingEvent({
        event,
        digest,
        createdAt,
        subscription: object,
        orderId: null,
        amountMinor: null,
        currency: null,
        paymentId: null,
        status: 'cancelled',
      });
    } else if (event.type === 'customer.subscription.updated'
      && ['past_due', 'unpaid', 'incomplete_expired'].includes(object.status)) {
      billingEvent = buildStripeBillingEvent({
        event,
        digest,
        createdAt,
        subscription: object,
        orderId: null,
        amountMinor: null,
        currency: null,
        paymentId: null,
        status: 'past_due',
      });
    }

    if (!billingEvent) return jsonResponse({ received: true, ignored: true }, 200);
    const result = await processVerifiedEvent(billingEvent);
    return jsonResponse({ received: true, result }, 200);
  } catch (error) {
    console.error('Stripe webhook processing failed:', error);
    return jsonResponse({ error: 'Could not process the verified Stripe event.' }, 500);
  }
});

async function verifyStripeSignature(rawBody: string, header: string, secret: string) {
  let timestamp = '';
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.split('=', 2);
    if (key === 't' && value && !timestamp) timestamp = value;
    if (key === 'v1' && value) signatures.push(value);
  }
  if (!/^\d+$/.test(timestamp) || signatures.length === 0
    || signatures.some(signature => !/^[0-9a-f]{64}$/i.test(signature))) return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return false;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = Array.from(new Uint8Array(await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(signedPayload)
  )), byte => byte.toString(16).padStart(2, '0')).join('');
  return signatures.some(signature => secureEquals(signature.toLowerCase(), expected));
}

async function fetchStripeSubscription(secretKey: string, subscriptionId: string) {
  const response = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    headers: { Authorization: `Basic ${btoa(`${secretKey}:`)}` },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data.id !== 'string') {
    throw new Error('Could not retrieve the Stripe subscription for verification.');
  }
  return data;
}

function buildStripeBillingEvent(input: {
  event: Record<string, any>;
  digest: string;
  createdAt: string | null;
  subscription: Record<string, any>;
  orderId: unknown;
  amountMinor: unknown;
  currency: unknown;
  paymentId: string | null;
  status: string;
}) {
  const subscription = input.subscription;
  return {
    p_provider: 'stripe',
    p_event_id: input.event.id,
    p_event_type: input.event.type,
    p_payload_sha256: input.digest,
    p_event_created_at: input.createdAt,
    p_order_id: parseOrderId(input.orderId),
    p_provider_subscription_id: subscription.id,
    p_provider_customer_id: asProviderId(subscription.customer),
    p_provider_payment_id: input.paymentId,
    p_status: input.status,
    p_period_start: typeof subscription.current_period_start === 'number'
      ? new Date(subscription.current_period_start * 1000).toISOString() : null,
    p_period_end: typeof subscription.current_period_end === 'number'
      ? new Date(subscription.current_period_end * 1000).toISOString() : null,
    p_amount_minor: typeof input.amountMinor === 'number' ? input.amountMinor : null,
    p_currency: typeof input.currency === 'string' ? input.currency.toUpperCase() : null,
  };
}
