
 // ============================================================
 // MEI ONE MARKETPLACE
 // FILE 20: PRODUCTION M-PESA STK PUSH
 // Path: supabase/functions/marketplace-mpesa-stkpush/index.ts
 //
 // Safaricom PayBill: 4095377
 // Transaction type: CustomerPayBillOnline
 // Environment: Production
 //
 // Responsibilities:
 // - Authenticate the customer.
 // - Verify marketplace order ownership.
 // - Validate order amount and currency.
 // - Prevent duplicate active payment attempts.
 // - Initiate Safaricom STK Push.
 // - Record the CheckoutRequestID in payments.
 // - Never mark an order as paid on STK acceptance.
 //
 // Requires:
 // - marketplace_orders
 // - payments
 // - File 33 callback function
 // ============================================================

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MPESA_CONSUMER_KEY = Deno.env.get("MPESA_CONSUMER_KEY") ?? "";
const MPESA_CONSUMER_SECRET =
  Deno.env.get("MPESA_CONSUMER_SECRET") ?? "";
const MPESA_PASSKEY = Deno.env.get("MPESA_PASSKEY") ?? "";

const MPESA_SHORTCODE =
  Deno.env.get("MPESA_SHORTCODE") ?? "4095377";

const MPESA_TRANSACTION_TYPE =
  Deno.env.get("MPESA_TRANSACTION_TYPE") ?? "CustomerPayBillOnline";

const MPESA_ENVIRONMENT =
  (Deno.env.get("MPESA_ENVIRONMENT") ?? "production").toLowerCase();

const MPESA_CALLBACK_URL =
  Deno.env.get("MPESA_CALLBACK_URL") ?? "";

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") ?? "https://mei-one.com"
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const DARAJA_BASE_URL =
  MPESA_ENVIRONMENT === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

const EXPECTED_CALLBACK_URL =
  `${SUPABASE_URL.replace(/\/+$/, "")}/functions/v1/marketplace-mpesa-callback`;

const authClient =
  SUPABASE_URL && SUPABASE_ANON_KEY
    ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      })
    : null;

const adminClient =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      })
    : null;

type JsonObject = Record<string, unknown>;

function jsonResponse(
  body: JsonObject,
  status = 200,
  origin = "",
): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }

  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function getString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizePhone(value: unknown): string | null {
  let phone = getString(value).replace(/[\s()+-]/g, "");

  if (phone.startsWith("0")) {
    phone = `254${phone.slice(1)}`;
  } else if (phone.startsWith("7") || phone.startsWith("1")) {
    phone = `254${phone}`;
  }

  if (!/^254[17]\d{8}$/.test(phone)) {
    return null;
  }

  return phone;
}

function validUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);
}

async function fetchJson(
  url: string,
  options: RequestInit,
): Promise<JsonObject> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });

    const responseText = await response.text();

    let result: unknown;

    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error(`External service returned invalid JSON (${response.status})`);
    }

    if (!response.ok) {
      throw new Error(`External service request failed (${response.status})`);
    }

    if (!result || typeof result !== "object") {
      throw new Error("External service returned an invalid response");
    }

    return result as JsonObject;
  } finally {
    clearTimeout(timeout);
  }
}

async function getAccessToken(): Promise<string> {
  const credentials = btoa(
    `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`,
  );

  const result = await fetchJson(
    `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: "GET",
      headers: {
        Authorization: `Basic ${credentials}`,
        Accept: "application/json",
      },
    },
  );

  const token = getString(result.access_token);

  if (!token) {
    throw new Error("Safaricom did not return an access token");
  }

  return token;
}

function getDarajaTimestamp(): string {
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

  const values: Record<string, string> = {};

  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = part.value;
    }
  }

  return (
    values.year +
    values.month +
    values.day +
    values.hour +
    values.minute +
    values.second
  );
}

function validateConfiguration(): string | null {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    return "Supabase configuration is incomplete";
  }

  if (
    !MPESA_CONSUMER_KEY ||
    !MPESA_CONSUMER_SECRET ||
    !MPESA_PASSKEY
  ) {
    return "Daraja credentials are incomplete";
  }

  if (MPESA_ENVIRONMENT !== "production") {
    return "This deployment is configured for production only";
  }

  if (MPESA_SHORTCODE !== "4095377") {
    return "Production PayBill shortcode configuration is incorrect";
  }

  if (MPESA_TRANSACTION_TYPE !== "CustomerPayBillOnline") {
    return "PayBill transaction type must be CustomerPayBillOnline";
  }

  if (MPESA_CALLBACK_URL !== EXPECTED_CALLBACK_URL) {
    return "M-Pesa callback URL does not match the marketplace callback function";
  }

  if (!ALLOWED_ORIGINS.includes("https://mei-one.com")) {
    return "MEI One production origin is not allowed";
  }

  return null;
}

async function initiateStkPush(
  phone: string,
  amount: number,
  accountReference: string,
  orderDescription: string,
): Promise<JsonObject> {
  const accessToken = await getAccessToken();
  const timestamp = getDarajaTimestamp();

  const password = btoa(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );

  return await fetchJson(
    `${DARAJA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: MPESA_SHORTCODE,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: phone,
        PartyB: MPESA_SHORTCODE,
        PhoneNumber: phone,
        CallBackURL: MPESA_CALLBACK_URL,
        AccountReference: accountReference,
        TransactionDesc: orderDescription.slice(0, 100),
      }),
    },
  );
}

Deno.serve(async (request: Request): Promise<Response> => {
  const origin = request.headers.get("origin") ?? "";

  if (request.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return new Response(null, { status: 403 });
    }

    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin || "https://mei-one.com",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "authorization, content-type, apikey",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  if (request.method !== "POST") {
    return jsonResponse(
      { success: false, error: "Method not allowed" },
      405,
      origin,
    );
  }

  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return jsonResponse(
      { success: false, error: "Origin not allowed" },
      403,
      origin,
    );
  }

  const configurationError = validateConfiguration();

  if (configurationError) {
    console.error("Marketplace STK configuration error:", configurationError);

    return jsonResponse(
      {
        success: false,
        error: "M-Pesa payment service is not correctly configured",
      },
      503,
      origin,
    );
  }

  if (!authClient || !adminClient) {
    return jsonResponse(
      { success: false, error: "Payment service is unavailable" },
      503,
      origin,
    );
  }

  try {
    // --------------------------------------------------------
    // 1. Authenticate customer
    // --------------------------------------------------------

    const authorization = request.headers.get("authorization") ?? "";

    if (!authorization.toLowerCase().startsWith("bearer ")) {
      return jsonResponse(
        { success: false, error: "Authentication required" },
        401,
        origin,
      );
    }

    const accessToken = authorization.slice(7).trim();

    if (!accessToken) {
      return jsonResponse(
        { success: false, error: "Authentication required" },
        401,
        origin,
      );
    }

    const { data: authData, error: authError } =
      await authClient.auth.getUser(accessToken);

    if (authError || !authData.user) {
      return jsonResponse(
        { success: false, error: "Invalid or expired customer session" },
        401,
        origin,
      );
    }

    const userId = authData.user.id;

    // --------------------------------------------------------
    // 2. Validate request
    // --------------------------------------------------------

    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        { success: false, error: "Invalid JSON request" },
        400,
        origin,
      );
    }

    if (!body || typeof body !== "object") {
      return jsonResponse(
        { success: false, error: "Invalid request body" },
        400,
        origin,
      );
    }

    const input = body as JsonObject;
    const orderId = getString(input.order_id);

    const phoneInput =
      input.phone_number ??
      input.phone ??
      input.customer_phone;

    const phone = normalizePhone(phoneInput);

    if (!validUuid(orderId)) {
      return jsonResponse(
        { success: false, error: "A valid order ID is required" },
        400,
        origin,
      );
    }

    if (!phone) {
      return jsonResponse(
        {
          success: false,
          error: "Enter a valid Kenyan M-Pesa phone number, such as 0712345678",
        },
        400,
        origin,
      );
    }

    // --------------------------------------------------------
    // 3. Retrieve and verify order ownership
    // --------------------------------------------------------

    const { data: order, error: orderError } = await adminClient
      .from("marketplace_orders")
      .select(
        "id, order_number, customer_user_id, total_amount, currency, payment_status, order_status",
      )
      .eq("id", orderId)
      .eq("customer_user_id", userId)
      .maybeSingle();

    if (orderError) {
      console.error("Order lookup failed:", orderError.message);

      return jsonResponse(
        { success: false, error: "Unable to verify your order" },
        500,
        origin,
      );
    }

    if (!order) {
      return jsonResponse(
        { success: false, error: "Order not found" },
        404,
        origin,
      );
    }

    const orderStatus = getString(order.order_status).toLowerCase();
    const orderPaymentStatus =
      getString(order.payment_status).toLowerCase();

    if (["cancelled", "canceled", "void", "voided"].includes(orderStatus)) {
      return jsonResponse(
        { success: false, error: "This order has been cancelled" },
        409,
        origin,
      );
    }

    if (orderPaymentStatus === "paid") {
      return jsonResponse(
        { success: false, error: "This order has already been paid" },
        409,
        origin,
      );
    }

    const currency = getString(order.currency).toUpperCase();
    const orderAmount = Number(order.total_amount);

    if (currency !== "KES") {
      return jsonResponse(
        { success: false, error: "Only KES marketplace orders are supported" },
        409,
        origin,
      );
    }

    if (
      !Number.isFinite(orderAmount) ||
      orderAmount <= 0 ||
      !Number.isInteger(orderAmount)
    ) {
      return jsonResponse(
        { success: false, error: "Order total is invalid for M-Pesa payment" },
        409,
        origin,
      );
    }

    if (orderAmount > 250000) {
      return jsonResponse(
        { success: false, error: "Order amount exceeds the configured M-Pesa single-transaction limit" },
        409,
        origin,
      );
    }

    // --------------------------------------------------------
    // 4. Prevent duplicate active attempts
    // --------------------------------------------------------

    const { data: existingAttempts, error: attemptsError } =
      await adminClient
        .from("payments")
        .select("id, payment_status, created_at")
        .eq("marketplace_order_id", order.id)
        .eq("user_id", userId)
        .eq("payment_method", "mpesa")
        .in("payment_status", ["pending", "processing"])
        .order("created_at", { ascending: false })
        .limit(1);

    if (attemptsError) {
      console.error("Payment attempt lookup failed:", attemptsError.message);

      return jsonResponse(
        { success: false, error: "Unable to check existing payment attempts" },
        500,
        origin,
      );
    }

    if (existingAttempts && existingAttempts.length > 0) {
      return jsonResponse(
        {
          success: false,
          error: "An M-Pesa payment request is already active for this order. Check its payment status before trying again.",
          code: "ACTIVE_PAYMENT_ATTEMPT",
          order_id: order.id,
        },
        409,
        origin,
      );
    }

    // --------------------------------------------------------
    // 5. Initiate PayBill STK Push
    // --------------------------------------------------------

    const accountReference = getString(order.order_number) || order.id;

    const darajaResult = await initiateStkPush(
      phone,
      orderAmount,
      accountReference,
      `MEI One Order ${accountReference}`,
    );

    const responseCode = getString(darajaResult.ResponseCode);
    const checkoutRequestId = getString(darajaResult.CheckoutRequestID);
    const merchantRequestId = getString(darajaResult.MerchantRequestID);
    const customerMessage = getString(darajaResult.CustomerMessage);
    const responseDescription = getString(darajaResult.ResponseDescription);

    if (responseCode !== "0" || !checkoutRequestId) {
      console.error("Safaricom STK request was not accepted", {
        responseCode,
        responseDescription,
      });

      return jsonResponse(
        {
          success: false,
          error: "Safaricom could not initiate the M-Pesa payment request. Please try again.",
          code: "STK_REQUEST_REJECTED",
        },
        502,
        origin,
      );
    }

    // --------------------------------------------------------
    // 6. Record the payment attempt
    // --------------------------------------------------------

    const { data: payment, error: insertError } = await adminClient
      .from("payments")
      .insert({
        marketplace_order_id: order.id,
        user_id: userId,
        amount: orderAmount,
        currency: "KES",
        payment_method: "mpesa",
        payment_status: "processing",
        external_reference: checkoutRequestId,
      })
      .select(
        "id, marketplace_order_id, amount, currency, payment_method, payment_status, external_reference, created_at",
      )
      .single();

    if (insertError || !payment) {
      // The STK request has already been sent to Safaricom.
      // Do not claim that no request was made. The transaction
      // may still complete and require manual reconciliation.
      console.error("CRITICAL: STK initiated but payment record insert failed", {
        orderId: order.id,
        checkoutRequestId,
        merchantRequestId,
        databaseError: insertError?.message ?? "No payment row returned",
      });

      return jsonResponse(
        {
          success: false,
          error: "M-Pesa request was sent, but the payment record could not be saved. Do not initiate another payment. Contact MEI One support and provide your order number.",
          code: "PAYMENT_RECORD_SAVE_FAILED",
          order_id: order.id,
          checkout_request_id: checkoutRequestId,
        },
        500,
        origin,
      );
    }

    // --------------------------------------------------------
    // 7. Return STK initiation result
    // --------------------------------------------------------

    return jsonResponse(
      {
        success: true,
        message: customerMessage ||
          "M-Pesa payment request sent. Check your phone and enter your M-Pesa PIN.",
        order_id: order.id,
        order_number: order.order_number,
        payment_id: payment.id,
        checkout_request_id: checkoutRequestId,
        merchant_request_id: merchantRequestId || null,
        phone_number: phone,
        amount: orderAmount,
        currency: "KES",
        transaction_type: "CustomerPayBillOnline",
        shortcode: MPESA_SHORTCODE,
        payment_status: "processing",
        next_step: "Complete the M-Pesa prompt on your phone, then wait for payment confirmation.",
      },
      200,
      origin,
    );
  } catch (error) {
    console.error(
      "Marketplace STK Push error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: "Unable to initiate M-Pesa payment. Please try again or contact support.",
      },
      500,
      origin,
    );
  }
});
