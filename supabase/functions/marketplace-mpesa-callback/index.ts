
// ============================================================
// MEI ONE MARKETPLACE
// FILE 33: SAFARICOM M-PESA CALLBACK
// Path: supabase/functions/marketplace-mpesa-callback/index.ts
//
// Replaces File 31.
//
// Workflow:
// 1. Receive Safaricom STK callback.
// 2. Validate callback structure and successful result.
// 3. Extract CheckoutRequestID, receipt and amount.
// 4. Find the matching marketplace payment.
// 5. Verify the transaction independently using Daraja STK Query.
// 6. Call File 32 atomic finalization RPC.
// 7. Acknowledge the callback.
//
// This function never treats an STK Push acceptance as payment.
// ============================================================

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MPESA_CONSUMER_KEY = Deno.env.get("MPESA_CONSUMER_KEY") ?? "";
const MPESA_CONSUMER_SECRET =
  Deno.env.get("MPESA_CONSUMER_SECRET") ?? "";
const MPESA_PASSKEY = Deno.env.get("MPESA_PASSKEY") ?? "";
const MPESA_SHORTCODE = Deno.env.get("MPESA_SHORTCODE") ?? "";
const MPESA_ENVIRONMENT =
  (Deno.env.get("MPESA_ENVIRONMENT") ?? "production").toLowerCase();

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") ?? "https://mei-one.com"
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const DARAJA_BASE_URL =
  MPESA_ENVIRONMENT === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

const supabase =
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

  return new Response(JSON.stringify(body), { status, headers });
}

function getTimestamp(): string {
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

function safeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safeNumber(value: unknown): number | null {
  if (
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    return null;
  }

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchJson(
  url: string,
  options: RequestInit,
): Promise<JsonObject> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });

    const text = await response.text();

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`Daraja returned non-JSON response (${response.status})`);
    }

    if (!response.ok) {
      throw new Error(`Daraja request failed (${response.status})`);
    }

    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid Daraja response");
    }

    return parsed as JsonObject;
  } finally {
    clearTimeout(timeout);
  }
}

async function getDarajaAccessToken(): Promise<string> {
  if (!MPESA_CONSUMER_KEY || !MPESA_CONSUMER_SECRET) {
    throw new Error("Daraja credentials are not configured");
  }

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

  const token = safeString(result.access_token);

  if (!token) {
    throw new Error("Daraja did not return an access token");
  }

  return token;
}

async function verifyWithDaraja(
  checkoutRequestId: string,
): Promise<{ verified: boolean; resultCode: string }> {
  if (!MPESA_SHORTCODE || !MPESA_PASSKEY) {
    throw new Error("Daraja shortcode or passkey is not configured");
  }

  const timestamp = getTimestamp();

  const password = btoa(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );

  const token = await getDarajaAccessToken();

  const result = await fetchJson(
    `${DARAJA_BASE_URL}/mpesa/stkpushquery/v1/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: MPESA_SHORTCODE,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      }),
    },
  );

  const responseCode = safeString(result.ResponseCode);
  const resultCode = safeString(result.ResultCode);

  return {
    verified: responseCode === "0" && resultCode === "0",
    resultCode,
  };
}

function extractCallback(body: unknown): {
  checkoutRequestId: string;
  merchantRequestId: string;
  resultCode: number | null;
  receipt: string;
  amount: number | null;
} {
  if (!body || typeof body !== "object") {
    throw new Error("Invalid callback body");
  }

  const root = body as JsonObject;
  const bodyObject = root.Body as JsonObject | undefined;
  const callback = bodyObject?.stkCallback as JsonObject | undefined;

  if (!callback) {
    throw new Error("Missing STK callback object");
  }

  const checkoutRequestId = safeString(callback.CheckoutRequestID);
  const merchantRequestId = safeString(callback.MerchantRequestID);
  const resultCode = safeNumber(callback.ResultCode);

  if (!checkoutRequestId || resultCode === null) {
    throw new Error("Callback is missing required transaction fields");
  }

  let receipt = "";
  let amount: number | null = null;

  const metadataObject = callback.CallbackMetadata as
    | JsonObject
    | undefined;

  const items = Array.isArray(metadataObject?.Item)
    ? metadataObject.Item
    : [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;

    const entry = item as JsonObject;
    const name = safeString(entry.Name);
    const value = entry.Value;

    if (name === "MpesaReceiptNumber") {
      receipt = safeString(value);
    }

    if (name === "Amount") {
      amount = safeNumber(value);
    }
  }

  return {
    checkoutRequestId,
    merchantRequestId,
    resultCode,
    receipt,
    amount,
  };
}

function callbackAcknowledgement(): JsonObject {
  return {
    ResultCode: 0,
    ResultDesc: "Accepted",
  };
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
        "Access-Control-Allow-Headers": "content-type, authorization",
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

  // Safaricom server callbacks may not include an Origin header.
  // Browser requests with an unapproved origin are rejected.
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return jsonResponse(
      { success: false, error: "Origin not allowed" },
      403,
      origin,
    );
  }

  if (
    !supabase ||
    !MPESA_CONSUMER_KEY ||
    !MPESA_CONSUMER_SECRET ||
    !MPESA_PASSKEY ||
    !MPESA_SHORTCODE
  ) {
    console.error("Marketplace callback configuration is incomplete");

    return jsonResponse(
      { success: false, error: "Payment service is not configured" },
      500,
      origin,
    );
  }

  try {
    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        { success: false, error: "Invalid JSON callback" },
        400,
        origin,
      );
    }

    const callback = extractCallback(body);

    // A non-zero callback is a failed or unsuccessful STK result.
    // Do not mark the payment paid or change the order.
    // Reconciliation can investigate unresolved attempts.
    if (callback.resultCode !== 0) {
      console.info("Marketplace STK callback was not successful", {
        checkoutRequestId: callback.checkoutRequestId,
        resultCode: callback.resultCode,
      });

      return jsonResponse(callbackAcknowledgement(), 200, origin);
    }

    if (!callback.receipt || callback.amount === null) {
      console.error("Successful callback is missing receipt or amount", {
        checkoutRequestId: callback.checkoutRequestId,
      });

      // A successful result without its receipt cannot be finalized.
      return jsonResponse(
        { success: false, error: "Payment receipt metadata is incomplete" },
        500,
        origin,
      );
    }

    // --------------------------------------------------------
    // Find the matching payment attempt
    // --------------------------------------------------------

    const { data: payment, error: paymentError } = await supabase
      .from("payments")
      .select(
        "id, marketplace_order_id, user_id, amount, currency, payment_method, payment_status, external_reference, transaction_reference",
      )
      .eq("external_reference", callback.checkoutRequestId)
      .eq("payment_method", "mpesa")
      .maybeSingle();

    if (paymentError) {
      console.error("Marketplace payment lookup failed", paymentError.message);

      return jsonResponse(
        { success: false, error: "Unable to verify payment record" },
        500,
        origin,
      );
    }

    if (!payment || !payment.marketplace_order_id) {
      console.error("No marketplace payment matches callback", {
        checkoutRequestId: callback.checkoutRequestId,
      });

      // Do not finalize an unknown payment.
      return jsonResponse(
        { success: false, error: "Payment record not found" },
        500,
        origin,
      );
    }

    if (String(payment.currency).toUpperCase() !== "KES") {
      console.error("Unexpected payment currency", {
        paymentId: payment.id,
      });

      return jsonResponse(
        { success: false, error: "Payment currency mismatch" },
        409,
        origin,
      );
    }

    if (Number(payment.amount) !== callback.amount) {
      console.error("Callback amount mismatch", {
        paymentId: payment.id,
        callbackAmount: callback.amount,
      });

      return jsonResponse(
        { success: false, error: "Payment amount mismatch" },
        409,
        origin,
      );
    }

    // --------------------------------------------------------
    // Independently query Safaricom Daraja
    // --------------------------------------------------------

    const verification = await verifyWithDaraja(
      callback.checkoutRequestId,
    );

    if (!verification.verified) {
      console.error("Daraja STK query did not confirm payment", {
        paymentId: payment.id,
        resultCode: verification.resultCode,
      });

      // Do not finalize. This may require later reconciliation.
      return jsonResponse(
        { success: false, error: "Safaricom has not verified this payment" },
        503,
        origin,
      );
    }

    // --------------------------------------------------------
    // Call File 32 atomic finalizer
    // --------------------------------------------------------

    const { data: finalization, error: finalizationError } =
      await supabase.rpc(
        "mei_finalize_marketplace_mpesa_payment",
        {
          p_payment_id: payment.id,
          p_checkout_request_id: callback.checkoutRequestId,
          p_receipt: callback.receipt,
          p_verified_amount: callback.amount,
          p_verified_currency: "KES",
        },
      );

    if (finalizationError) {
      console.error("Atomic payment finalization failed", {
        paymentId: payment.id,
        code: finalizationError.code,
        message: finalizationError.message,
      });

      // Return an error so the unresolved payment can be retried
      // or reconciled. Do not acknowledge a database failure as paid.
      return jsonResponse(
        { success: false, error: "Payment finalization failed" },
        500,
        origin,
      );
    }

    if (
      !finalization ||
      typeof finalization !== "object" ||
      (finalization as JsonObject).success !== true
    ) {
      console.error("Atomic finalizer returned an unexpected result", {
        paymentId: payment.id,
      });

      return jsonResponse(
        { success: false, error: "Payment finalization was not confirmed" },
        500,
        origin,
      );
    }

    console.info("Marketplace M-Pesa payment finalized", {
      paymentId: payment.id,
      orderId: payment.marketplace_order_id,
      receipt: callback.receipt,
    });

    return jsonResponse(
      callbackAcknowledgement(),
      200,
      origin,
    );
  } catch (error) {
    console.error(
      "Marketplace M-Pesa callback error",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      { success: false, error: "Callback processing failed" },
      500,
      origin,
    );
  }
});
