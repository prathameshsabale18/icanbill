import {
  asTimestamp,
  hmacSha256,
  jsonResponse,
  parseOrderId,
  processVerifiedEvent,
  secureEquals,
  sha256Hex,
} from '../_shared/billingWebhook.ts';

Deno.serve(async request => {
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405);
  const webhookSecret = Deno.env.get('RAZORPAY_WEBHOOK_SECRET');
  const keyId = Deno.env.get('RAZORPAY_KEY_ID');
  const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
  if (!webhookSecret || !keyId || !keySecret) {
    return jsonResponse({ error: 'Razorpay webhook is not configured.' }, 503);
  }
  if (Number(request.headers.get('content-length') || 0) > 2_000_000) {
    return jsonResponse({ error: 'Webhook payload is too large.' }, 413);
  }

  try {
    const rawBody = new Uint8Array(await request.arrayBuffer());
    const signature = request.headers.get('X-Razorpay-Signature') || '';
    const eventId = request.headers.get('x-razorpay-event-id') || '';
    if (!/^[0-9a-f]{64}$/i.test(signature) || !eventId) {
      return jsonResponse({ error: 'Webhook signature or event ID is missing.' }, 400);
    }
    const expectedSignature = await hmacSha256(webhookSecret, rawBody);
    if (!secureEquals(signature.toLowerCase(), expectedSignature)) {
      return jsonResponse({ error: 'Invalid Razorpay signature.' }, 400);
    }
    const rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    const event = JSON.parse(rawText);
    if (typeof event?.event !== 'string' || !event?.payload) {
      return jsonResponse({ error: 'Invalid Razorpay event.' }, 400);
    }
    const digest = await sha256Hex(rawBody);
    const createdAt = asTimestamp(event.created_at);
    let billingEvent: Record<string, unknown> | null = null;

    if (event.event === 'subscription.charged') {
      const subscription = event.payload.subscription?.entity;
      const payment = event.payload.payment?.entity;
      if (!subscription?.id || !payment?.id) {
        return jsonResponse({ error: 'Charged subscription event is incomplete.' }, 400);
      }
      const verifiedPayment = await fetchCapturedPayment(keyId, keySecret, payment.id);
      if (verifiedPayment.status !== 'captured'
        || verifiedPayment.amount !== payment.amount
        || verifiedPayment.currency !== payment.currency
        || (verifiedPayment.subscription_id && verifiedPayment.subscription_id !== subscription.id)) {
        return jsonResponse({ error: 'The Razorpay charge could not be verified as captured.' }, 400);
      }
      billingEvent = {
        p_provider: 'razorpay',
        p_event_id: eventId,
        p_event_type: event.event,
        p_payload_sha256: digest,
        p_event_created_at: createdAt,
        p_order_id: parseOrderId(subscription.notes?.order_id),
        p_provider_subscription_id: subscription.id,
        p_provider_customer_id: subscription.customer_id || null,
        p_provider_payment_id: verifiedPayment.id,
        p_status: 'active',
        p_period_start: asTimestamp(subscription.current_start),
        p_period_end: asTimestamp(subscription.current_end),
        p_amount_minor: verifiedPayment.amount,
        p_currency: typeof verifiedPayment.currency === 'string' ? verifiedPayment.currency.toUpperCase() : null,
      };
    } else if (event.event === 'subscription.halted' || event.event === 'payment.failed') {
      const subscription = event.payload.subscription?.entity;
      if (!subscription?.id) return jsonResponse({ received: true, ignored: true }, 200);
      billingEvent = {
        p_provider: 'razorpay',
        p_event_id: eventId,
        p_event_type: event.event,
        p_payload_sha256: digest,
        p_event_created_at: createdAt,
        p_order_id: null,
        p_provider_subscription_id: subscription.id,
        p_provider_customer_id: subscription.customer_id || null,
        p_provider_payment_id: null,
        p_status: 'past_due',
        p_period_start: null,
        p_period_end: null,
        p_amount_minor: null,
        p_currency: null,
      };
    } else if (event.event === 'subscription.cancelled') {
      const subscription = event.payload.subscription?.entity;
      if (!subscription?.id) return jsonResponse({ received: true, ignored: true }, 200);
      billingEvent = {
        p_provider: 'razorpay',
        p_event_id: eventId,
        p_event_type: event.event,
        p_payload_sha256: digest,
        p_event_created_at: createdAt,
        p_order_id: null,
        p_provider_subscription_id: subscription.id,
        p_provider_customer_id: subscription.customer_id || null,
        p_provider_payment_id: null,
        p_status: 'cancelled',
        p_period_start: null,
        p_period_end: null,
        p_amount_minor: null,
        p_currency: null,
      };
    }

    if (!billingEvent) return jsonResponse({ received: true, ignored: true }, 200);
    const result = await processVerifiedEvent(billingEvent);
    return jsonResponse({ received: true, result }, 200);
  } catch (error) {
    console.error('Razorpay webhook processing failed:', error);
    return jsonResponse({ error: 'Could not process the verified Razorpay event.' }, 500);
  }
});

async function fetchCapturedPayment(keyId: string, keySecret: string, paymentId: string) {
  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}` },
  });
  const payment = await response.json().catch(() => null);
  if (!response.ok || payment?.id !== paymentId) {
    throw new Error('Could not retrieve the Razorpay payment for verification.');
  }
  return payment;
}
