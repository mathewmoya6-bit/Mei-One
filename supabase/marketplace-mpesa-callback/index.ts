
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA CALLBACK
//
// File:
// supabase/functions/marketplace-mpesa-callback/index.ts
//
// Responsibilities:
// - Receive Safaricom Daraja STK Push callbacks.
// - Match callback to an existing payment attempt.
// - Verify the transaction through Daraja STK Query.
// - Check amount and currency against the order.
// - Record receipt and successful payment.
// - Prevent duplicate callback processing.
// - Never downgrade a verified paid transaction.
//
// IMPORTANT:
// This implementation uses the existing payments and marketplace_orders
// tables. A production deployment still requires testing against the actual
// Daraja callback payload and database schema.
// ============================================================================

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MPESA_CONSUMER_KEY =
  Deno.env.get("MPESA_CONSUMER_KEY") ?? "";

const MPESA_CONSUMER_SECRET =
  Deno.env.get("MPESA_CONSUMER_SECRET") ?? "";

const MPESA_PASSKEY =
  Deno.env.get("MPESA_PASSKEY") ?? "";

const MPESA_SHORTCODE =
  Deno.env.get("MPESA_SHORTCODE") ?? "";

const MPESA_ENVIRONMENT =
  (Deno.env.get("MPESA_ENVIRONMENT") || "production").toLowerCase();

const DARAJA_BASE_URL =
  MPESA_ENVIRONMENT === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

// ---------------------------------------------------------------------------
// Supabase client
// ---------------------------------------------------------------------------

const admin = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  },
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResponse(
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function safeAmount(value: unknown): number | null {
  const amount = Number(value);

  if (!Number.isFinite(amount) || amount < 0) {
    return null;
  }

  return amount;
}

function getTimestamp(): string {
  const now = new Date();

  return [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
    String(now.getUTCSeconds()).padStart(2, "0"),
  ].join("");
}

function getStkPassword(timestamp: string): string {
  return btoa(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );
}

function isConfigurationValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_SERVICE_ROLE_KEY &&
    MPESA_CONSUMER_KEY &&
    MPESA_CONSUMER_SECRET &&
    MPESA_PASSKEY &&
    MPESA_SHORTCODE &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL) &&
    ["production", "sandbox"].includes(MPESA_ENVIRONMENT),
  );
}

// ---------------------------------------------------------------------------
// Daraja OAuth
// ---------------------------------------------------------------------------

async function getAccessToken(): Promise<string> {
  const credentials = btoa(
    `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`,
  );

  const response = await fetch(
    `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: {
        Authorization: `Basic ${credentials}`,
      },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) {
    throw new Error("Daraja authentication failed.");
  }

  const result: unknown = await response.json();

  if (
    !isObject(result) ||
    typeof result.access_token !== "string"
  ) {
    throw new Error("Invalid Daraja authentication response.");
  }

  return result.access_token;
}

// ---------------------------------------------------------------------------
// Daraja STK Query verification
// ---------------------------------------------------------------------------

interface DarajaVerification {
  verified: boolean;
  resultCode: string | null;
  description: string | null;
}

async function verifyWithDaraja(
  accessToken: string,
  checkoutRequestId: string,
): Promise<DarajaVerification> {
  const timestamp = getTimestamp();

  const response = await fetch(
    `${DARAJA_BASE_URL}/mpesa/stkpushquery/v1/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        BusinessShortCode: MPESA_SHORTCODE,
        Password: getStkPassword(timestamp),
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      }),
      signal: AbortSignal.timeout(20000),
    },
  );

  const result: unknown = await response.json().catch(() => null);

  if (!response.ok || !isObject(result)) {
    return {
      verified: false,
      resultCode: null,
      description: "Daraja verification unavailable.",
    };
  }

  const resultCode =
    result.ResultCode === undefined ||
      result.ResultCode === null
      ? null
      : String(result.ResultCode);

  return {
    verified: resultCode === "0",
    resultCode,
    description: typeof result.ResultDesc === "string"
      ? result.ResultDesc
      : null,
  };
}

// ---------------------------------------------------------------------------
// Callback extraction
// ---------------------------------------------------------------------------

interface CallbackDetails {
  checkoutRequestId: string;
  merchantRequestId: string | null;
  resultCode: string;
  resultDescription: string;
  amount: number | null;
  mpesaReceiptNumber: string | null;
  phoneNumber: string | null;
  transactionDate: string | null;
}

function extractCallback(
  body: Record<string, unknown>,
): CallbackDetails | null {
  const stkCallback = body.Body &&
    isObject(body.Body) &&
    isObject(body.Body.stkCallback)
    ? body.Body.stkCallback
    : null;

  if (!stkCallback) {
    return null;
  }

  const checkoutRequestId =
    String(stkCallback.CheckoutRequestID ?? "").trim();

  if (!checkoutRequestId) {
    return null;
  }

  const resultCode = String(
    stkCallback.ResultCode ?? "",
  );

  const metadata =
    isObject(stkCallback.CallbackMetadata)
      ? stkCallback.CallbackMetadata
      : {};

  const items = Array.isArray(metadata.Item)
    ? metadata.Item
    : [];

  const values: Record<string, unknown> = {};

  for (const item of items) {
    if (!isObject(item)) continue;

    const name = String(item.Name ?? "");

    if (name) {
      values[name] = item.Value;
    }
  }

  const amount = safeAmount(values.Amount);

  return {
    checkoutRequestId,
    merchantRequestId: stkCallback.MerchantRequestID
      ? String(stkCallback.MerchantRequestID)
      : null,
    resultCode,
    resultDescription: String(
      stkCallback.ResultDesc ?? "",
    ),
    amount,
    mpesaReceiptNumber: values.MpesaReceiptNumber
      ? String(values.MpesaReceiptNumber).trim()
      : null,
    phoneNumber: values.PhoneNumber
      ? String(values.PhoneNumber)
      : null,
    transactionDate: values.TransactionDate
      ? String(values.TransactionDate)
      : null,
  };
}

// ---------------------------------------------------------------------------
// Safe callback acknowledgement
// ---------------------------------------------------------------------------

function acknowledge(): Response {
  return jsonResponse({
    ResultCode: 0,
    ResultDesc: "Accepted",
  });
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return jsonResponse(
      {
        success: false,
        error: "Method not allowed.",
      },
      405,
    );
  }

  if (!isConfigurationValid()) {
    console.error(
      "Marketplace callback configuration is incomplete.",
    );

    // Return a non-success response so Safaricom can retry.
    return jsonResponse(
      {
        success: false,
        error: "Callback service unavailable.",
      },
      503,
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 1. Read and validate callback body
    // -----------------------------------------------------------------------

    const rawBody = await req.text();

    if (new TextEncoder().encode(rawBody).length > 65536) {
      return jsonResponse(
        {
          success: false,
          error: "Callback payload too large.",
        },
        413,
      );
    }

    let body: unknown;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse(
        {
          success: false,
          error: "Invalid callback JSON.",
        },
        400,
      );
    }

    if (!isObject(body)) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid callback payload.",
        },
        400,
      );
    }

    const callback = extractCallback(body);

    if (!callback) {
      console.error("Invalid marketplace STK callback structure.");

      return jsonResponse(
        {
          success: false,
          error: "Invalid callback structure.",
        },
        400,
      );
    }

    // -----------------------------------------------------------------------
    // 2. Find matching payment attempt
    // -----------------------------------------------------------------------

    const { data: payment, error: paymentError } = await admin
      .from("payments")
      .select(
        [
          "id",
          "marketplace_order_id",
          "user_id",
          "amount",
          "currency",
          "payment_method",
          "payment_status",
          "external_reference",
          "transaction_reference",
          "paid_at",
          "created_at",
        ].join(","),
      )
      .eq("external_reference", callback.checkoutRequestId)
      .eq("payment_method", "mpesa")
      .maybeSingle();

    if (paymentError) {
      console.error(
        "Callback payment lookup failed:",
        paymentError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Payment lookup failed.",
        },
        500,
      );
    }

    if (!payment) {
      console.error(
        "No payment matched callback CheckoutRequestID.",
      );

      // Acknowledge unknown callbacks to avoid endless retries.
      // The event must be investigated using secure server logs.
      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 3. Confirm marketplace order relationship
    // -----------------------------------------------------------------------

    if (
      !payment.marketplace_order_id ||
      !payment.user_id
    ) {
      console.error(
        "Matched payment is missing its marketplace order relationship.",
      );

      return acknowledge();
    }

    const { data: order, error: orderError } = await admin
      .from("marketplace_orders")
      .select(
        [
          "id",
          "customer_user_id",
          "total_amount",
          "currency",
          "payment_status",
          "order_status",
        ].join(","),
      )
      .eq("id", payment.marketplace_order_id)
      .eq("customer_user_id", payment.user_id)
      .maybeSingle();

    if (orderError || !order) {
      console.error(
        "Marketplace order could not be verified for callback.",
        orderError?.message ?? "",
      );

      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 4. Match callback amount to order and payment
    // -----------------------------------------------------------------------

    const orderAmount = safeAmount(order.total_amount);
    const paymentAmount = safeAmount(payment.amount);

    const callbackAmount = callback.amount;

    const amountMatches =
      orderAmount !== null &&
      paymentAmount !== null &&
      callbackAmount !== null &&
      orderAmount === paymentAmount &&
      orderAmount === callbackAmount;

    const currencyMatches =
      String(order.currency ?? "").toUpperCase() ===
        String(payment.currency ?? "").toUpperCase() &&
      String(order.currency ?? "").toUpperCase() === "KES";

    if (!amountMatches || !currencyMatches) {
      console.error(
        "Marketplace callback amount or currency mismatch.",
        payment.id,
      );

      // Do not update the order or payment.
      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 5. Handle duplicate and already-finalized callbacks
    // -----------------------------------------------------------------------

    const existingPaymentStatus =
      String(payment.payment_status ?? "").toLowerCase();

    const existingOrderStatus =
      String(order.payment_status ?? "").toLowerCase();

    if (
      existingPaymentStatus === "paid" &&
      existingOrderStatus === "paid" &&
      payment.transaction_reference &&
      callback.mpesaReceiptNumber &&
      payment.transaction_reference === callback.mpesaReceiptNumber
    ) {
      // Idempotent duplicate: same verified receipt and same paid records.
      return acknowledge();
    }

    if (
      existingPaymentStatus === "paid" ||
      existingOrderStatus === "paid"
    ) {
      console.error(
        "Callback conflicts with an existing paid transaction.",
        payment.id,
      );

      // Never downgrade or overwrite a paid transaction.
      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 6. Failed callback handling
    // -----------------------------------------------------------------------

    if (callback.resultCode !== "0") {
      // Do not automatically mark a transaction failed based only on
      // callback metadata. Query Daraja first; some callbacks may be
      // delayed or inconsistent.
      const token = await getAccessToken();

      const verification = await verifyWithDaraja(
        token,
        callback.checkoutRequestId,
      );

      if (!verification.verified) {
        // Leave the payment unresolved.
        return acknowledge();
      }

      // A callback claiming failure with a successful STK Query is a
      // conflict. Do not change payment status.
      console.error(
        "Conflicting callback and Daraja query result.",
        payment.id,
      );

      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 7. Verify successful callback with Daraja
    // -----------------------------------------------------------------------

    if (!callback.mpesaReceiptNumber) {
      console.error(
        "Successful callback is missing M-Pesa receipt.",
        payment.id,
      );

      return acknowledge();
    }

    const token = await getAccessToken();

    const verification = await verifyWithDaraja(
      token,
      callback.checkoutRequestId,
    );

    if (!verification.verified) {
      // No database change on an inconclusive Daraja result.
      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 8. Prevent duplicate receipt use
    // -----------------------------------------------------------------------

    const { data: receiptMatches, error: receiptError } =
      await admin
        .from("payments")
        .select("id")
        .eq("transaction_reference", callback.mpesaReceiptNumber)
        .neq("id", payment.id)
        .limit(1);

    if (receiptError) {
      console.error(
        "Unable to check duplicate M-Pesa receipt.",
        receiptError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Receipt verification unavailable.",
        },
        500,
      );
    }

    if (receiptMatches && receiptMatches.length > 0) {
      console.error(
        "M-Pesa receipt is already linked to another payment.",
        payment.id,
      );

      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 9. Verify order is still eligible for payment completion
    // -----------------------------------------------------------------------

    if (
      String(order.order_status ?? "").toLowerCase() === "cancelled"
    ) {
      console.error(
        "Successful payment received for a cancelled marketplace order.",
        order.id,
      );

      // Do not silently activate a cancelled order.
      // Keep this for manual reconciliation.
      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 10. Update payment record
    //
    // Only the payment row is updated here.
    // The order is deliberately not marked paid in this step.
    //
    // A separate atomic database operation is needed to guarantee that
    // payment and order are changed together without race conditions.
    // -----------------------------------------------------------------------

    const { data: updatedPayment, error: updatePaymentError } =
      await admin
        .from("payments")
        .update({
          payment_status: "paid",
          transaction_reference: callback.mpesaReceiptNumber,
          paid_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", payment.id)
        .eq("payment_status", "processing")
        .select("id,payment_status")
        .maybeSingle();

    if (updatePaymentError) {
      console.error(
        "Marketplace payment update failed.",
        updatePaymentError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to record payment confirmation.",
        },
        500,
      );
    }

    if (!updatedPayment) {
      // Another callback or process may have changed the payment.
      // Do not attempt a second update blindly.
      return acknowledge();
    }

    // -----------------------------------------------------------------------
    // 11. Return acknowledgement
    //
    // The payment row is recorded as paid.
    // The order remains unchanged until the atomic finalization
    // operation is implemented and deployed.
    // -----------------------------------------------------------------------

    return acknowledge();
  } catch (error) {
    console.error(
      "Marketplace callback error:",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: "Callback processing failed.",
      },
      500,
    );
  }
});
