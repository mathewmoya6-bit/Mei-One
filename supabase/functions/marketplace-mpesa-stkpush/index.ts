
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const MPESA_CONSUMER_KEY = Deno.env.get("MPESA_CONSUMER_KEY")!;
const MPESA_CONSUMER_SECRET = Deno.env.get("MPESA_CONSUMER_SECRET")!;
const MPESA_PASSKEY = Deno.env.get("MPESA_PASSKEY")!;
const MPESA_SHORTCODE = Deno.env.get("MPESA_SHORTCODE") || "4095377";
const MPESA_CALLBACK_URL = Deno.env.get("MPESA_CALLBACK_URL")!;
const MPESA_ENVIRONMENT = Deno.env.get("MPESA_ENVIRONMENT") || "production";
const MPESA_TRANSACTION_TYPE =
  Deno.env.get("MPESA_TRANSACTION_TYPE") || "CustomerPayBillOnline";
const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const API_BASE = MPESA_ENVIRONMENT === "sandbox"
  ? "https://sandbox.safaricom.co.ke"
  : "https://api.safaricom.co.ke";

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const json = (body: unknown, status = 200, origin = "") =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "authorization, apikey, content-type, x-client-info",
      "Vary": "Origin",
    },
  });

function requiredEnv() {
  const required = {
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY,
    MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET,
    MPESA_PASSKEY,
    MPESA_SHORTCODE,
    MPESA_CALLBACK_URL,
  };

  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
}

function normalizePhone(value: string): string | null {
  let phone = value.replace(/[\s()+-]/g, "");

  if (phone.startsWith("0")) phone = `254${phone.slice(1)}`;
  if (phone.startsWith("7") || phone.startsWith("1")) {
    phone = `254${phone}`;
  }

  return /^254[71]\d{8}$/.test(phone) ? phone : null;
}

function darajaTimestamp(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value || "";

  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

function base64(value: string): string {
  return btoa(value);
}

async function getAccessToken(): Promise<string> {
  const credentials = btoa(
    `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`,
  );

  const response = await fetch(
    `${API_BASE}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: "GET",
      headers: { Authorization: `Basic ${credentials}` },
    },
  );

  const result = await response.json().catch(() => ({}));

  if (!response.ok || !result.access_token) {
    throw new Error("M-Pesa authentication failed. Check Daraja credentials.");
  }

  return result.access_token as string;
}

function stkPassword(timestamp: string): string {
  return base64(`${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`);
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") || "";

  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return json({ success: false, error: "Origin not allowed." }, 403);
  }

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "authorization, apikey, content-type, x-client-info",
        "Vary": "Origin",
      },
    });
  }

  if (req.method !== "POST") {
    return json({ success: false, error: "Method not allowed." }, 405, origin);
  }

  const missing = requiredEnv();
  if (missing.length) {
    return json({
      success: false,
      error: "Payment service is not configured.",
      missing_environment_variables: missing,
    }, 503, origin);
  }

  try {
    const authorization = req.headers.get("authorization") || "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      return json({ success: false, error: "Sign-in is required." }, 401, origin);
    }

    const token = match[1];

    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });

    const { data: userData, error: userError } = await userClient.auth.getUser();

    if (userError || !userData.user) {
      return json({ success: false, error: "Invalid or expired session." }, 401, origin);
    }

    const user = userData.user;
    const payload = await req.json().catch(() => null);

    if (!payload || typeof payload !== "object") {
      return json({ success: false, error: "Invalid request body." }, 400, origin);
    }

    const orderId = String(payload.order_id || "").trim();
    const phone = normalizePhone(String(payload.phone_number || ""));

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
      return json({ success: false, error: "A valid order ID is required." }, 400, origin);
    }

    if (!phone) {
      return json({
        success: false,
        error: "Enter a valid Kenyan Safaricom number, e.g. 0712345678.",
      }, 400, origin);
    }

    const { data: order, error: orderError } = await admin
      .from("marketplace_orders")
      .select("id, order_number, customer_user_id, total_amount, currency, payment_status, order_status")
      .eq("id", orderId)
      .eq("customer_user_id", user.id)
      .maybeSingle();

    if (orderError) {
      console.error("Order lookup failed:", orderError.message);
      return json({ success: false, error: "Unable to verify this order." }, 500, origin);
    }

    if (!order) {
      return json({ success: false, error: "Order not found." }, 404, origin);
    }

    if (order.currency !== "KES") {
      return json({ success: false, error: "M-Pesa checkout supports KES orders only." }, 400, origin);
    }

    if (order.payment_status === "paid") {
      return json({ success: false, error: "This order has already been paid." }, 409, origin);
    }

    if (order.order_status === "cancelled") {
      return json({ success: false, error: "This order has been cancelled." }, 409, origin);
    }

    const amount = Number(order.total_amount);

    if (!Number.isSafeInteger(amount) || amount < 1) {
      return json({
        success: false,
        error: "The order total must be a whole KES amount greater than zero.",
      }, 400, origin);
    }

    // Prevent another active attempt for this order.
    const { data: existing, error: existingError } = await admin
      .from("payments")
      .select("id, payment_status, external_reference")
      .eq("marketplace_order_id", order.id)
      .in("payment_status", ["pending", "processing"])
      .limit(1)
      .maybeSingle();

    if (existingError) {
      console.error("Payment lookup failed:", existingError.message);
      return json({
        success: false,
        error: "Unable to check existing payment attempts. Confirm File 19 is installed.",
      }, 500, origin);
    }

    if (existing) {
      return json({
        success: false,
        error: "A payment attempt is already being processed for this order.",
        payment_id: existing.id,
        payment_status: existing.payment_status,
      }, 409, origin);
    }

    // Authenticate with Daraja before creating a payment row.
    const accessToken = await getAccessToken();

    const { data: payment, error: paymentError } = await admin
      .from("payments")
      .insert({
        user_id: user.id,
        marketplace_order_id: order.id,
        amount,
        currency: "KES",
        payment_method: "mpesa",
        payment_status: "processing",
        processing_fee: 0,
        processing_fee_snapshot: {
          source: "marketplace_stk_push",
          note: "No active KES processing rate was configured at implementation time.",
        },
      })
      .select("id")
      .single();

    if (paymentError || !payment) {
      console.error("Payment record creation failed:", paymentError?.message);
      return json({
        success: false,
        error: "Could not create the payment attempt. Check File 19 and payment table permissions.",
      }, 500, origin);
    }

    const timestamp = darajaTimestamp();
    const password = stkPassword(timestamp);

    const stkPayload = {
      BusinessShortCode: MPESA_SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: MPESA_TRANSACTION_TYPE,
      Amount: amount,
      PartyA: phone,
      PartyB: MPESA_SHORTCODE,
      PhoneNumber: phone,
      CallBackURL: MPESA_CALLBACK_URL,
      AccountReference: String(order.order_number || "MEIORDER").slice(0, 12),
      TransactionDesc: "MEI MARKET",
    };

    let stkResponse: Response;
    let stkResult: Record<string, unknown>;

    try {
      stkResponse = await fetch(
        `${API_BASE}/mpesa/stkpush/v1/processrequest`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(stkPayload),
        },
      );

      stkResult = await stkResponse.json().catch(() => ({}));
    } catch {
      // The request may have reached Safaricom. Keep the attempt processing
      // until the callback/reconciliation process establishes its outcome.
      return json({
        success: true,
        status: "processing",
        message: "The payment request outcome is being checked. Do not retry yet.",
        payment_id: payment.id,
      }, 202, origin);
    }

    const responseCode = String(stkResult.ResponseCode ?? "");

    if (!stkResponse.ok || responseCode !== "0") {
      await admin
        .from("payments")
        .update({
          payment_status: "failed",
          external_reference: String(stkResult.CheckoutRequestID || "") || null,
        })
        .eq("id", payment.id);

      console.error("STK initiation rejected:", {
        http_status: stkResponse.status,
        response_code: responseCode,
      });

      return json({
        success: false,
        error: "Safaricom did not accept the STK Push request. Please check the number and try again.",
      }, 502, origin);
    }

    const checkoutRequestId = String(stkResult.CheckoutRequestID || "");
    const merchantRequestId = String(stkResult.MerchantRequestID || "");

    if (!checkoutRequestId) {
      // Without a CheckoutRequestID, automated callback matching is not possible.
      // Leave the payment processing for manual reconciliation.
      console.error("STK accepted without CheckoutRequestID.");
      return json({
        success: true,
        status: "processing",
        message: "Safaricom accepted the request, but confirmation details are incomplete. Do not retry.",
        payment_id: payment.id,
      }, 202, origin);
    }

    const { error: updateError } = await admin
      .from("payments")
      .update({
        external_reference: checkoutRequestId,
        processing_fee_snapshot: {
          source: "marketplace_stk_push",
          checkout_request_id: checkoutRequestId,
          merchant_request_id: merchantRequestId,
          note: "No active KES processing rate was configured at implementation time.",
        },
      })
      .eq("id", payment.id);

    if (updateError) {
      // Safaricom may already be processing the request. Do not mark failed.
      console.error("Could not save STK reference:", updateError.message);
    }

    return json({
      success: true,
      status: "processing",
      message: String(stkResult.CustomerMessage || "STK Push sent. Enter your M-Pesa PIN on your phone."),
      payment_id: payment.id,
      order_id: order.id,
      checkout_request_id: checkoutRequestId,
    }, 202, origin);
  } catch (error) {
    // Do not log credentials, tokens, phone numbers or raw provider responses.
    console.error(
      "Marketplace STK Push error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return json({
      success: false,
      error: "The payment service could not complete the request. Please try again later.",
    }, 500, origin);
  }
});
