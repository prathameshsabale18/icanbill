const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const maxEncodedFileLength = 14 * 1024 * 1024;

const responseSchema = {
  type: 'OBJECT',
  properties: {
    clientName: { type: 'STRING', description: 'The company issuing the PO' },
    poNo: { type: 'STRING', description: 'Purchase Order Number' },
    poDate: { type: 'STRING', description: 'Purchase Order Date' },
    clientAddress: { type: 'STRING', description: 'Delivery or billing address' },
    clientGstin: { type: 'STRING', description: 'GSTIN of the client' },
    clientVendorCode: { type: 'STRING', description: 'Our vendor code with the client' },
    items: {
      type: 'ARRAY',
      description: 'List of line items/products',
      items: {
        type: 'OBJECT',
        properties: {
          description: { type: 'STRING', description: 'Item description or part code' },
          quantity: { type: 'NUMBER', description: 'Quantity' },
          rate: { type: 'NUMBER', description: 'Unit price' },
          per: { type: 'STRING', description: 'Unit of measure e.g. Nos, Pcs' },
          hsn: { type: 'STRING', description: 'HSN Code' },
        },
      },
    },
  },
};

Deno.serve(async request => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405);
  }

  const apiKey = Deno.env.get('GEMINI_API_KEY');
  if (!apiKey) {
    return jsonResponse(
      { error: 'Purchase order extraction is not configured. Contact your administrator.' },
      503
    );
  }

  let creditTransactionId: string | null = null;
  let creditSettled = false;
  let refundUrl: string | null = null;
  let serviceRoleKey: string | null = null;
  try {
    const authorization = request.headers.get('Authorization');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    if (!authorization) {
      return jsonResponse({ error: 'Sign in before using purchase order extraction.' }, 401);
    }
    if (!supabaseUrl || !supabaseAnonKey) {
      return jsonResponse({ error: 'Purchase order extraction is not configured.' }, 503);
    }
    serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || null;
    if (!serviceRoleKey) {
      return jsonResponse({ error: 'AI credit settlement is not configured.' }, 503);
    }
    refundUrl = `${supabaseUrl}/rest/v1/rpc/refund_ai_credit`;

    const accessResponse = await fetch(
      `${supabaseUrl}/rest/v1/rpc/get_subscription_status`,
      {
        method: 'POST',
        headers: {
          apikey: supabaseAnonKey,
          Authorization: authorization,
          'Content-Type': 'application/json',
        },
        body: '{}',
      }
    );
    if (!accessResponse.ok) {
      return jsonResponse(
        { error: 'Could not verify your iCanBill subscription. Sign in again and retry.' },
        403
      );
    }
    const subscription = await accessResponse.json();
    if (!subscription?.active) {
      return jsonResponse(
        { error: 'An active iCanBill subscription is required for purchase order extraction.' },
        403
      );
    }

    const body = await request.json();
    const mimeType = body?.mimeType;
    const data = body?.data;
    if (
      !['application/pdf', 'image/jpeg'].includes(mimeType) ||
      typeof data !== 'string' ||
      data.length === 0 ||
      data.length > maxEncodedFileLength ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    ) {
      return jsonResponse({ error: 'Upload a valid PDF or JPG file under 10 MB.' }, 400);
    }

    const decoded = Uint8Array.from(atob(data), character => character.charCodeAt(0));
    const validPdf = mimeType === 'application/pdf'
      && new TextDecoder().decode(decoded.slice(0, 4)) === '%PDF';
    const validJpeg = mimeType === 'image/jpeg'
      && decoded.length >= 3
      && decoded[0] === 0xff && decoded[1] === 0xd8 && decoded[2] === 0xff;
    if (!validPdf && !validJpeg) {
      return jsonResponse({ error: 'The file content does not match the selected file type.' }, 400);
    }

    const creditResponse = await fetch(`${supabaseUrl}/rest/v1/rpc/consume_ai_credit`, {
      method: 'POST',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    if (!creditResponse.ok) {
      const creditError = await creditResponse.text().catch(() => '');
      const noCredits = /no ai credits remain/i.test(creditError);
      return jsonResponse({
        error: noCredits
          ? 'No AI credits remain for this billing period. Add a credit pack or wait for the monthly reset.'
          : 'Could not authorize an AI credit for this business. Refresh your session and retry.',
      }, noCredits ? 402 : 403);
    }
    const credit = await creditResponse.json();
    if (typeof credit?.transaction_id !== 'string') {
      return jsonResponse({ error: 'The AI credit service returned an invalid response.' }, 503);
    }
    creditTransactionId = credit.transaction_id;

    const fileType = mimeType === 'application/pdf' ? 'PDF' : 'JPG';
    const models = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];
    const requestBody = JSON.stringify({
      contents: [{
        parts: [
          {
            text: `You are a data extractor. From this purchase order ${fileType}, extract ONLY the requested fields as compact JSON. Keep string values under 100 characters. Do not include an explanation.`,
          },
          { inline_data: { mime_type: mimeType, data } },
        ],
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema,
        maxOutputTokens: 8192,
      },
    });

    let geminiResponse: Response | null = null;
    for (const model of models) {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: requestBody,
        }
      );

      if (response.ok) {
        geminiResponse = response;
        break;
      }

      const upstreamError = await response.json().catch(() => null);
      const message = upstreamError?.error?.message;
      if (response.status !== 429 && response.status < 500) {
        return jsonResponse(
          { error: typeof message === 'string' ? message : 'Gemini could not process this document.' },
          502
        );
      }
      console.warn(`Gemini model ${model} is temporarily unavailable (${response.status}); trying fallback.`);
    }

    if (!geminiResponse) {
      return jsonResponse(
        { error: 'Gemini is temporarily busy. Please retry in a little while.' },
        503
      );
    }

    const result = await geminiResponse.json();
    const text = result?.candidates?.[0]?.content?.parts
      ?.map((part: { text?: string }) => part.text || '')
      .join('');
    if (!text) {
      return jsonResponse({ error: 'Gemini returned no purchase order data.' }, 502);
    }

    let extractedData: unknown;
    try {
      extractedData = JSON.parse(text);
    } catch {
      return jsonResponse({ error: 'Gemini returned invalid purchase order data.' }, 502);
    }

    creditSettled = true;
    return jsonResponse({ extractedData }, 200);
  } catch (error) {
    console.error('Purchase order extraction failed:', error);
    return jsonResponse({ error: 'Could not process the purchase order.' }, 500);
  } finally {
    if (creditTransactionId && !creditSettled && refundUrl && serviceRoleKey) {
      const refundResponse = await fetch(refundUrl, {
        method: 'POST',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ p_transaction_id: creditTransactionId }),
      }).catch(() => null);
      if (!refundResponse?.ok) {
        console.error('Could not return the reserved AI credit after extraction failed.');
      }
    }
  }
});

function jsonResponse(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}
