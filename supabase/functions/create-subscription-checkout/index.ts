const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const planCodes = new Set(['starter', 'professional', 'business']);
const billingCycles = new Set(['monthly', 'annual']);

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405);

  const authorization = request.headers.get('Authorization');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const appBaseUrl = Deno.env.get('APP_BASE_URL')?.replace(/\/$/, '');
  if (!authorization || !supabaseUrl || !anonKey) {
    return jsonResponse({ error: 'Sign in before starting checkout.' }, 401);
  }
  if (!serviceRoleKey || !appBaseUrl) {
    return jsonResponse({ error: 'Subscription checkout is not configured.' }, 503);
  }
  if (!appBaseUrl.startsWith('https://') && !/^http:\/\/localhost(?::\d+)?$/.test(appBaseUrl)) {
    return jsonResponse({ error: 'The configured application URL must use HTTPS.' }, 503);
  }

  try {
    if (Number(request.headers.get('content-length') || 0) > 2048) {
      return jsonResponse({ error: 'Invalid checkout request.' }, 413);
    }
    const body = await request.json();
    const planCode = body?.planCode;
    const billingCycle = body?.billingCycle;
    const currency = body?.currency;
    const idempotencyKey = body?.idempotencyKey;
    if (!planCodes.has(planCode) || !billingCycles.has(billingCycle)
      || !['INR', 'USD'].includes(currency)
      || typeof idempotencyKey !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
      return jsonResponse({ error: 'Choose a valid plan, billing cycle, currency, and checkout request.' }, 400);
    }

    const provider = currency === 'INR' ? 'razorpay' : 'stripe';
    const prepared = await rpc(supabaseUrl, anonKey, authorization, 'prepare_subscription_checkout', {
      p_plan_code: planCode,
      p_billing_cycle: billingCycle,
      p_currency: currency,
      p_provider: provider,
      p_idempotency_key: idempotencyKey,
    });
    if (prepared.checkout_url) {
      return jsonResponse({ checkoutUrl: prepared.checkout_url, orderId: prepared.order_id }, 200);
    }

    const providerCheckout = provider === 'stripe'
      ? await createStripeCheckout(prepared, appBaseUrl)
      : await createRazorpaySubscription(prepared);

    await fetch(`${supabaseUrl}/rest/v1/rpc/attach_provider_checkout`, {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_order_id: prepared.order_id,
        p_provider_checkout_id: providerCheckout.checkoutId,
        p_provider_subscription_id: providerCheckout.subscriptionId,
        p_checkout_url: providerCheckout.url,
      }),
    }).then(async response => {
      if (!response.ok) throw new Error('Could not record the provider checkout securely.');
    });

    return jsonResponse({ checkoutUrl: providerCheckout.url, orderId: prepared.order_id }, 200);
  } catch (error) {
    console.error('Subscription checkout failed:', error);
    return jsonResponse({ error: error instanceof Error ? error.message : 'Could not start checkout.' }, 502);
  }
});

async function createStripeCheckout(order: Record<string, unknown>, appBaseUrl: string) {
  const secretKey = Deno.env.get('STRIPE_SECRET_KEY');
  const priceId = Deno.env.get(`STRIPE_PRICE_${String(order.plan_code).toUpperCase()}_USD_${String(order.billing_cycle).toUpperCase()}`);
  if (!secretKey || !priceId) throw new Error('Stripe credentials or price configuration is missing.');

  const auth = `Basic ${btoa(`${secretKey}:`)}`;
  const priceResponse = await fetch(`https://api.stripe.com/v1/prices/${encodeURIComponent(priceId)}`, {
    headers: { Authorization: auth },
  });
  const price = await priceResponse.json();
  if (!priceResponse.ok || price.active !== true
    || price.unit_amount !== order.amount_minor
    || String(price.currency).toUpperCase() !== order.currency
    || price.recurring?.interval !== (order.billing_cycle === 'annual' ? 'year' : 'month')
    || price.recurring?.interval_count !== 1) {
    throw new Error('Stripe price does not match the configured iCanBill plan.');
  }

  const params = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': '1',
    'client_reference_id': String(order.organization_id),
    'metadata[order_id]': String(order.order_id),
    'metadata[organization_id]': String(order.organization_id),
    'metadata[plan_code]': String(order.plan_code),
    'metadata[billing_cycle]': String(order.billing_cycle),
    'metadata[currency]': String(order.currency),
    'subscription_data[metadata][order_id]': String(order.order_id),
    'subscription_data[metadata][organization_id]': String(order.organization_id),
    'subscription_data[metadata][plan_code]': String(order.plan_code),
    'subscription_data[metadata][billing_cycle]': String(order.billing_cycle),
    'subscription_data[metadata][currency]': String(order.currency),
    success_url: `${appBaseUrl}/?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${appBaseUrl}/?billing=cancelled`,
  });
  const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: auth,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': String(order.order_id),
    },
    body: params,
  });
  const session = await response.json();
  if (!response.ok || typeof session.url !== 'string') {
    throw new Error('Stripe could not create the hosted checkout session.');
  }
  return { checkoutId: session.id, subscriptionId: null, url: session.url };
}

async function createRazorpaySubscription(order: Record<string, unknown>) {
  const keyId = Deno.env.get('RAZORPAY_KEY_ID');
  const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
  const planId = Deno.env.get(`RAZORPAY_PLAN_${String(order.plan_code).toUpperCase()}_INR_${String(order.billing_cycle).toUpperCase()}`);
  if (!keyId || !keySecret || !planId) throw new Error('Razorpay credentials or plan configuration is missing.');
  const auth = `Basic ${btoa(`${keyId}:${keySecret}`)}`;

  const planResponse = await fetch(`https://api.razorpay.com/v1/plans/${encodeURIComponent(planId)}`, {
    headers: { Authorization: auth },
  });
  const plan = await planResponse.json();
  const expectedPeriod = order.billing_cycle === 'annual' ? 'yearly' : 'monthly';
  if (!planResponse.ok || Number(plan.interval) !== 1 || plan.period !== expectedPeriod
    || Number(plan.item?.amount) !== order.amount_minor
    || String(plan.item?.currency).toUpperCase() !== order.currency) {
    throw new Error('Razorpay plan does not match the configured iCanBill price.');
  }

  const response = await fetch('https://api.razorpay.com/v1/subscriptions', {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plan_id: planId,
      total_count: 120,
      quantity: 1,
      customer_notify: true,
      notes: {
        order_id: String(order.order_id),
        organization_id: String(order.organization_id),
        plan_code: String(order.plan_code),
        billing_cycle: String(order.billing_cycle),
        currency: String(order.currency),
      },
    }),
  });
  const subscription = await response.json();
  if (!response.ok || typeof subscription.short_url !== 'string') {
    throw new Error('Razorpay could not create the hosted subscription checkout.');
  }
  return { checkoutId: subscription.id, subscriptionId: subscription.id, url: subscription.short_url };
}

async function rpc(
  supabaseUrl: string,
  anonKey: string,
  authorization: string,
  functionName: string,
  body: Record<string, unknown>,
) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${functionName}`, {
    method: 'POST',
    headers: { apikey: anonKey, Authorization: authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.message || 'The business is not authorized to start checkout.');
  return result;
}

function jsonResponse(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
