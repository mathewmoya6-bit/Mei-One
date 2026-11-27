
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — PRODUCTION M-PESA CALLBACK
// File: supabase/functions/marketplace-mpesa-callback/index.ts
//
// Responsibilities:
// 1. Receive Safaricom STK Push callback.
// 2. Locate the exact payment attempt.
// 3. Verify transaction independently using Daraja STK Query.
// 4. Validate receipt and amount.
// 5. Update payment and order records.
// 6. Handle duplicate callbacks and uncertain outcomes safely.
//
// IMPORTANT:
// A callback alone is NOT proof of payment.
// Only an independently verified Daraja transaction can mark an order paid.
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
  Deno.env.get("MPESA_SHORTCODE") || "4095377";

const MPESA_ENVIRONMENT =
  Deno.env.get("MPESA_ENVIRONMENT") || "production";

const MPESA_TRANSACTION_TYPE =
  Deno.env.get("MPESA_TRANSACTION_TYPE") ||
  "CustomerPayBillOnline";

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") || "https://mei-one.com"
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const API_BASE =
  MPESA_ENVIRONMENT === "sandbox"
    ? "https://sandbox.safaricom.co.ke"
    : "https://api.safaricom.co.ke";

const OAUTH_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 32_768;

const admin = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  },
);

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function callbackResponse(
  resultCode: number,
  resultDesc: string,
  status = 200,
): Response {
  return new Response(
    JSON.stringify({
      ResultCode: resultCode,
      ResultDesc: resultDesc,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

function jsonError(message: string, status = 400): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: message,
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

// ---------------------------------------------------------------------------
// Configuration validation
// ---------------------------------------------------------------------------

function validateConfiguration(): string | null {
  const required = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET,
    MPESA_PASSKEY,
  };

  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([key]) => key);

  if (missing.length) {
    return `Missing configuration: ${missing.join(", ")}`;
  }

  if (
    MPESA_ENVIRONMENT !== "production" &&
    MPESA_ENVIRONMENT !== "sandbox"
  ) {
    return "Invalid M-Pesa environment.";
  }

  if (!/^\d{5,7}$/.test(MPESA_SHORTCODE)) {
    return "Invalid M-Pesa shortcode.";
  }

  if (
    MPESA_TRANSACTION_TYPE !== "CustomerPayBillOnline" &&
    MPESA_TRANSACTION_TYPE !== "CustomerBuyGoodsOnline"
  ) {
    return "Invalid M-Pesa transaction type.";
  }

  return null;
}

// ---------------------------------------------------------------------------
// Daraja timestamp and password
// ---------------------------------------------------------------------------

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

  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";

  return (
    get("year") +
    get("month") +
    get("day") +
    get("hour") +
    get("minute") +
    get("second")
  );
}

function generatePassword(timestamp: string): string {
  return btoa(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );
}

// ---------------------------------------------------------------------------
// Daraja OAuth
// ---------------------------------------------------------------------------

async function getAccessToken(): Promise<string> {
  const credentials = btoa(
    `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`,
  );

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    OAUTH_TIMEOUT_MS,
  );

  try {
    const response = await fetch(
      `${API_BASE}/oauth/v1/generate?grant_type=client_credentials`,
      {
        method: "GET",
        headers: {
          Authorization: `Basic ${credentials}`,
        },
        signal: controller.signal,
      },
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.access_token) {
      console.error("Daraja OAuth failed:", {
        http_status: response.status,
        error_code: result?.errorCode ?? null,
      });

      throw new Error("Daraja authentication failed.");
    }

    return String(result.access_token);
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Daraja STK Query
// ---------------------------------------------------------------------------

interface QueryResult {
  responseCode: string;
  resultCode: string;
  resultDescription: string;
}

async function querySafaricomTransaction(
  checkoutRequestId: string,
): Promise<QueryResult> {
  const token = await getAccessToken();
  const timestamp = getDarajaTimestamp();

  const payload = {
    BusinessShortCode: MPESA_SHORTCODE,
    Password: generatePassword(timestamp),
    Timestamp: timestamp,
    CheckoutRequestID: checkoutRequestId,
  };

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    QUERY_TIMEOUT_MS,
  );

  try {
    const response = await fetch(
      `${API_BASE}/mpesa/stkpushquery/v1/query`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Daraja STK Query HTTP error:", {
        http_status: response.status,
        response_code: result?.ResponseCode ?? null,
      });

      throw new Error("Safaricom transaction query was unsuccessful.");
    }

    return {
      responseCode: String(result.ResponseCode ?? ""),
      resultCode:
        result.ResultCode === undefined ||
        result.ResultCode === null
          ? ""
          : String(result.ResultCode),
      resultDescription: String(result.ResultDesc ?? ""),
    };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Callback payload parsing
// ---------------------------------------------------------------------------

interface CallbackMetadataItem {
  Name?: string;
  Value?: string | number;
}

interface StkCallback {
  MerchantRequestID?: string;
  CheckoutRequestID?: string;
  ResultCode?: number;
  ResultDesc?: string;
  CallbackMetadata?: {
    Item?: CallbackMetadataItem[];
  };
}

function metadataValue(
  callback: StkCallback,
  name: string,
): string | null {
  const items = callback.CallbackMetadata?.Item ?? [];

  const item = items.find(
    (entry) => entry.Name === name,
  );

  if (
    !item ||
    item.Value === undefined ||
    item.Value === null
  ) {
    return null;
  }

  return String(item.Value);
}

function validReceipt(value: string | null): boolean {
  return Boolean(
    value && /^[A-Z0-9]{8,12}$/i.test(value),
  );
}

// ---------------------------------------------------------------------------
// Locate the exact payment attempt
// ---------------------------------------------------------------------------

async function findPayment(checkoutRequestId: string) {
  const { data, error } = await admin
    .from("payments")
    .select(
      "id, user_id, marketplace_order_id, amount, currency, payment_status, external_reference, transaction_reference",
    )
    .eq("external_reference", checkoutRequestId)
    .eq("payment_method", "mpesa")
    .not("marketplace_order_id", "is", null)
    .maybeSingle();

  if (error) {
    console.error("Payment lookup failed:", error.message);
    throw new Error("Unable to locate payment record.");
  }

  return data;
}

// ---------------------------------------------------------------------------
// Load associated marketplace order
// ---------------------------------------------------------------------------

async function findOrder(orderId: string) {
  const { data, error } = await admin
    .from("marketplace_orders")
    .select(
      "id, order_number, total_amount, currency, payment_status, order_status",
    )
    .eq("id", orderId)
    .maybeSingle();

  if (error) {
    console.error("Order lookup failed:", error.message);
    throw new Error("Unable to locate marketplace order.");
  }

  return data;
}

// ---------------------------------------------------------------------------
// Mark payment failed after verified Safaricom failure
// ---------------------------------------------------------------------------

async function markVerifiedFailure(
  paymentId: string,
  checkoutRequestId: string,
): Promise<void> {
  const { error } = await admin
    .from("payments")
    .update({
      payment_status: "failed",
    })
    .eq("id", paymentId)
    .eq("external_reference", checkoutRequestId)
    .eq("payment_status", "processing");

  if (error) {
    console.error(
      "Verified failure update failed:",
      error.message,
    );

    throw new Error("Could not record verified payment failure.");
  }
}

// ---------------------------------------------------------------------------
// Confirm paid payment
// ---------------------------------------------------------------------------

async function confirmPaidPayment(
  paymentId: string,
  orderId: string,
  checkoutRequestId: string,
  receiptNumber: string,
): Promise<void> {
  // First, record the verified payment.
  // The conditional update prevents a late callback from changing a failed
  // or otherwise resolved payment attempt.

  const { data: updatedPayment, error: paymentUpdateError } =
    await admin
      .from("payments")
      .update({
        payment_status: "paid",
        transaction_reference: receiptNumber,
        paid_at: new Date().toISOString(),
      })
      .eq("id", paymentId)
      .eq("external_reference", checkoutRequestId)
      .eq("payment_status", "processing")
      .select("id")
      .maybeSingle();

  if (paymentUpdateError) {
    console.error(
      "Payment confirmation update failed:",
      paymentUpdateError.message,
    );

    throw new Error("Could not confirm payment record.");
  }

  // If the payment was already marked paid, continue to repair/check the
  // associated order. This makes repeated callbacks useful for recovery.

  if (!updatedPayment) {
    const { data: existingPayment, error: existingError } =
      await admin
        .from("payments")
        .select("id, payment_status, transaction_reference")
        .eq("id", paymentId)
        .maybeSingle();

    if (existingError || !existingPayment) {
      throw new Error("Could not verify existing payment state.");
    }

    if (
      existingPayment.payment_status !== "paid" ||
      existingPayment.transaction_reference !== receiptNumber
    ) {
      throw new Error(
        "Payment attempt is no longer eligible for confirmation.",
      );
    }
  }

  // Then mark the order paid.
  // If this update fails, Safaricom may send the callback again.
  // The retry path above allows this order update to be repaired.

  const { error: orderUpdateError } = await admin
    .from("marketplace_orders")
    .update({
      payment_status: "paid",
      updated_at: new Date().toISOString(),
    })
    .eq("id", orderId)
    .neq("order_status", "cancelled");

  if (orderUpdateError) {
    console.error(
      "Order payment status update failed:",
      orderUpdateError.message,
    );

    throw new Error(
      "Payment was verified but the order update requires reconciliation.",
    );
  }
}

// ---------------------------------------------------------------------------
// Main callback handler
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return jsonError("Method not allowed.", 405);
  }

  const configurationError = validateConfiguration();

  if (configurationError) {
    console.error("Callback configuration error:", configurationError);

    return callbackResponse(
      1,
      "Callback service configuration error.",
      503,
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 1. Read and validate callback body
    // -----------------------------------------------------------------------

    const contentLength = Number(
      req.headers.get("content-length") || 0,
    );

    if (contentLength > MAX_BODY_BYTES) {
      return callbackResponse(1, "Invalid callback payload.", 413);
    }

    const rawBody = await req.text();

    if (
      new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES
    ) {
      return callbackResponse(1, "Invalid callback payload.", 413);
    }

    let body: Record<string, unknown>;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return callbackResponse(1, "Invalid JSON callback.");
    }

    const stkCallback = (
      body as {
        Body?: {
          stkCallback?: StkCallback;
        };
      }
    )?.Body?.stkCallback;

    if (!stkCallback) {
      return callbackResponse(1, "Invalid STK callback structure.");
    }

    const checkoutRequestId = String(
      stkCallback.CheckoutRequestID ?? "",
    ).trim();

    if (
      !checkoutRequestId ||
      checkoutRequestId.length > 128
    ) {
      return callbackResponse(1, "Missing checkout reference.");
    }

    // -----------------------------------------------------------------------
    // 2. Find payment by exact Safaricom CheckoutRequestID
    // -----------------------------------------------------------------------

    const payment = await findPayment(checkoutRequestId);

    if (!payment) {
      // Do not create a payment from an unsolicited callback.
      console.error("Unmatched Safaricom callback received.");

      return callbackResponse(
        0,
        "Callback received; no matching payment attempt.",
      );
    }

    if (!payment.marketplace_order_id) {
      return callbackResponse(
        0,
        "Callback received; payment is not a marketplace order.",
      );
    }

    // -----------------------------------------------------------------------
    // 3. Check associated order
    // -----------------------------------------------------------------------

    const order = await findOrder(payment.marketplace_order_id);

    if (!order) {
      console.error("Payment references a missing marketplace order.");

      return callbackResponse(
        1,
        "Associated order requires reconciliation.",
        500,
      );
    }

    // -----------------------------------------------------------------------
    // 4. Verify payment/order amount and currency
    // -----------------------------------------------------------------------

    const paymentAmount = Number(payment.amount);
    const orderAmount = Number(order.total_amount);

    if (
      payment.currency !== "KES" ||
      order.currency !== "KES" ||
      !Number.isSafeInteger(paymentAmount) ||
      !Number.isSafeInteger(orderAmount) ||
      paymentAmount !== orderAmount
    ) {
      console.error("Payment/order amount mismatch:", {
        payment_id: payment.id,
        order_id: order.id,
      });

      // Do not mark paid or failed. This needs manual investigation.
      return callbackResponse(
        0,
        "Transaction requires amount reconciliation.",
      );
    }

    // -----------------------------------------------------------------------
    // 5. Independently query Safaricom
    // -----------------------------------------------------------------------

    let query: QueryResult;

    try {
      query = await querySafaricomTransaction(
        checkoutRequestId,
      );
    } catch (error) {
      console.error(
        "Safaricom verification is currently unavailable:",
        error instanceof Error ? error.message : "Unknown error",
      );

      // Leave payment processing. A later callback or reconciliation job
      // can retry the verification.
      return callbackResponse(
        0,
        "Transaction received and awaiting independent verification.",
      );
    }

    // ResponseCode 0 means the query request was accepted.
    // ResultCode is the actual transaction result.

    if (query.responseCode !== "0" || query.resultCode === "") {
      console.error("Safaricom query is inconclusive:", {
        response_code: query.responseCode,
        result_code: query.resultCode,
      });

      return callbackResponse(
        0,
        "Transaction verification is still pending.",
      );
    }

    const callbackResultCode =
      stkCallback.ResultCode === undefined ||
      stkCallback.ResultCode === null
        ? ""
        : String(stkCallback.ResultCode);

    // The callback and independent query must agree.
    if (callbackResultCode !== query.resultCode) {
      console.error("Callback and query result mismatch:", {
        callback_result_code: callbackResultCode,
        query_result_code: query.resultCode,
      });

      return callbackResponse(
        0,
        "Transaction result mismatch; reconciliation required.",
      );
    }

    // -----------------------------------------------------------------------
    // 6. Handle verified unsuccessful payment
    // -----------------------------------------------------------------------

    if (query.resultCode !== "0") {
      if (payment.payment_status === "paid") {
        console.error(
          "Conflicting callback received for a previously paid payment.",
        );

        return callbackResponse(
          0,
          "Conflicting transaction result requires investigation.",
        );
      }

      if (payment.payment_status === "processing") {
        await markVerifiedFailure(
          payment.id,
          checkoutRequestId,
        );
      }

      return callbackResponse(
        0,
        "Verified unsuccessful transaction recorded.",
      );
    }

    // -----------------------------------------------------------------------
    // 7. Verify successful callback metadata
    // -----------------------------------------------------------------------

    const receiptNumber = metadataValue(
      stkCallback,
      "MpesaReceiptNumber",
    );

    const callbackAmount = metadataValue(
      stkCallback,
      "Amount",
    );

    const callbackPhone = metadataValue(
      stkCallback,
      "PhoneNumber",
    );

    if (!validReceipt(receiptNumber)) {
      console.error(
        "Verified success did not include a valid M-Pesa receipt.",
      );

      return callbackResponse(
        0,
        "Transaction requires receipt reconciliation.",
      );
    }

    if (
      callbackAmount === null ||
      !Number.isFinite(Number(callbackAmount)) ||
      Number(callbackAmount) !== paymentAmount
    ) {
      console.error(
        "M-Pesa callback amount does not match payment record.",
        { payment_id: payment.id },
      );

      return callbackResponse(
        0,
        "Transaction amount requires reconciliation.",
      );
    }

    if (
      !callbackPhone ||
      !/^254[71]\d{8}$/.test(callbackPhone)
    ) {
      console.error(
        "M-Pesa callback phone metadata is missing or invalid.",
      );

      return callbackResponse(
        0,
        "Transaction phone details require reconciliation.",
      );
    }

    // -----------------------------------------------------------------------
    // 8. Do not pay a cancelled order automatically
    // -----------------------------------------------------------------------

    if (order.order_status === "cancelled") {
      console.error(
        "Successful M-Pesa payment received for cancelled order.",
        {
          payment_id: payment.id,
          order_id: order.id,
          receipt: receiptNumber,
        },
      );

      // Money may have been received by Safaricom.
      // Leave this for an explicit refund/manual reconciliation workflow.
      return callbackResponse(
        0,
        "Payment received for cancelled order; manual reconciliation required.",
      );
    }

    // -----------------------------------------------------------------------
    // 9. Confirm payment and update order
    // -----------------------------------------------------------------------

    await confirmPaidPayment(
      payment.id,
      order.id,
      checkoutRequestId,
      receiptNumber,
    );

    console.info("Marketplace payment verified:", {
      payment_id: payment.id,
      order_id: order.id,
      order_number: order.order_number,
      receipt: receiptNumber,
      amount: paymentAmount,
      currency: "KES",
    });

    return callbackResponse(
      0,
      "Marketplace payment successfully verified.",
    );
  } catch (error) {
    console.error(
      "Marketplace M-Pesa callback processing error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    // A non-200 response may allow provider retries.
    // The payment remains recoverable through a repeated callback or
    // a separate reconciliation process.
    return callbackResponse(
      1,
      "Callback processing requires retry or reconciliation.",
      500,
    );
  }
});
