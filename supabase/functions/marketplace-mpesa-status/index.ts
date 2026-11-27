
// ============================================================
// MEI ONE MARKETPLACE
// FILE 34: M-PESA PAYMENT STATUS API
// Path: supabase/functions/marketplace-mpesa-status/index.ts
//
// Purpose:
// - Authenticate the customer.
// - Verify marketplace order ownership.
// - Retrieve the latest M-Pesa payment attempt.
// - Detect payment/order inconsistencies.
// - Return a safe status for the customer payment page.
// - Never modify payment or order records.
//
// Deploy as:
// marketplace-mpesa-status
// ============================================================

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") ?? "https://mei-one.com"
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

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

type PaymentStatus =
  | "pending"
  | "processing"
  | "paid"
  | "failed"
  | "cancelled"
  | "refunded"
  | "unknown";

function jsonResponse(
  body: JsonObject,
  status = 200,
  origin = "",
): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store, no-cache, must-revalidate",
    Pragma: "no-cache",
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

function normalizeStatus(value: unknown): PaymentStatus {
  const status = String(value ?? "").trim().toLowerCase();

  switch (status) {
    case "pending":
      return "pending";

    case "processing":
      return "processing";

    case "paid":
    case "completed":
    case "success":
    case "successful":
      return "paid";

    case "failed":
    case "failure":
      return "failed";

    case "cancelled":
    case "canceled":
      return "cancelled";

    case "refunded":
      return "refunded";

    default:
      return "unknown";
  }
}

function normalizeCurrency(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function numericAmount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const result = Number(value);

  return Number.isFinite(result) ? result : null;
}

function isCancelledOrder(value: unknown): boolean {
  const status = String(value ?? "").trim().toLowerCase();

  return [
    "cancelled",
    "canceled",
    "void",
    "voided",
  ].includes(status);
}

function buildMessage(
  status: PaymentStatus,
  reconciliationRequired: boolean,
  orderCancelled: boolean,
): string {
  if (reconciliationRequired) {
    return "Your payment requires verification. Please contact MEI One support. Do not make another payment until this is resolved.";
  }

  if (orderCancelled && status === "paid") {
    return "Payment was received for a cancelled order. Please contact MEI One support.";
  }

  if (status === "paid") {
    return "Your payment has been confirmed.";
  }

  if (status === "processing") {
    return "Your M-Pesa payment is being processed. Please wait for confirmation.";
  }

  if (status === "pending") {
    return "Your payment request is awaiting confirmation.";
  }

  if (status === "failed") {
    return "The payment attempt was unsuccessful. You may try again if the order is still active.";
  }

  if (status === "cancelled") {
    return "The payment request was cancelled. You may try again if the order is still active.";
  }

  if (status === "refunded") {
    return "This payment has been refunded. Contact MEI One support if you need assistance.";
  }

  return "Payment status is not yet available. Please refresh this page shortly.";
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
      {
        success: false,
        error: "Method not allowed",
      },
      405,
      origin,
    );
  }

  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return jsonResponse(
      {
        success: false,
        error: "Origin not allowed",
      },
      403,
      origin,
    );
  }

  if (!authClient || !adminClient) {
    console.error("Marketplace payment status configuration is incomplete");

    return jsonResponse(
      {
        success: false,
        error: "Payment status service is not configured",
      },
      500,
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
        {
          success: false,
          error: "Authentication required",
        },
        401,
        origin,
      );
    }

    const accessToken = authorization.slice(7).trim();

    if (!accessToken) {
      return jsonResponse(
        {
          success: false,
          error: "Authentication required",
        },
        401,
        origin,
      );
    }

    const { data: authData, error: authError } =
      await authClient.auth.getUser(accessToken);

    if (authError || !authData.user) {
      return jsonResponse(
        {
          success: false,
          error: "Your session is invalid or expired. Please sign in again.",
        },
        401,
        origin,
      );
    }

    const userId = authData.user.id;

    // --------------------------------------------------------
    // 2. Read and validate request
    // --------------------------------------------------------

    let body: unknown;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        {
          success: false,
          error: "Invalid JSON request",
        },
        400,
        origin,
      );
    }

    if (!body || typeof body !== "object") {
      return jsonResponse(
        {
          success: false,
          error: "Invalid request body",
        },
        400,
        origin,
      );
    }

    const requestBody = body as JsonObject;

    const orderId =
      typeof requestBody.order_id === "string"
        ? requestBody.order_id.trim()
        : "";

    // UUID validation prevents malformed identifiers.
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(orderId)) {
      return jsonResponse(
        {
          success: false,
          error: "A valid order ID is required",
        },
        400,
        origin,
      );
    }

    // --------------------------------------------------------
    // 3. Retrieve order and enforce ownership
    // --------------------------------------------------------

    const { data: order, error: orderError } = await adminClient
      .from("marketplace_orders")
      .select(
        "id, order_number, customer_user_id, total_amount, currency, payment_status, order_status, created_at, updated_at",
      )
      .eq("id", orderId)
      .eq("customer_user_id", userId)
      .maybeSingle();

    if (orderError) {
      console.error("Marketplace order lookup failed", orderError.message);

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve order status",
        },
        500,
        origin,
      );
    }

    // Do not reveal whether an order belonging to another user exists.
    if (!order) {
      return jsonResponse(
        {
          success: false,
          error: "Order not found",
        },
        404,
        origin,
      );
    }

    // --------------------------------------------------------
    // 4. Retrieve recent M-Pesa attempts for this order
    // --------------------------------------------------------

    const { data: attempts, error: paymentError } = await adminClient
      .from("payments")
      .select(
        "id, amount, currency, payment_method, payment_status, transaction_reference, paid_at, created_at, updated_at",
      )
      .eq("marketplace_order_id", order.id)
      .eq("user_id", userId)
      .eq("payment_method", "mpesa")
      .order("created_at", { ascending: false })
      .limit(20);

    if (paymentError) {
      console.error("Marketplace payment lookup failed", paymentError.message);

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve payment status",
        },
        500,
        origin,
      );
    }

    const paymentAttempts = attempts ?? [];
    const latest = paymentAttempts.length > 0
      ? paymentAttempts[0]
      : null;

    // --------------------------------------------------------
    // 5. Normalize order and payment state
    // --------------------------------------------------------

    const orderPaymentStatus = normalizeStatus(order.payment_status);
    const latestPaymentStatus = latest
      ? normalizeStatus(latest.payment_status)
      : "unknown";

    const orderAmount = numericAmount(order.total_amount);
    const orderCurrency = normalizeCurrency(order.currency);

    const paymentAmount = latest
      ? numericAmount(latest.amount)
      : null;

    const paymentCurrency = latest
      ? normalizeCurrency(latest.currency)
      : "";

    const orderCancelled = isCancelledOrder(order.order_status);

    const amountMatches =
      latest !== null &&
      orderAmount !== null &&
      paymentAmount !== null &&
      orderAmount === paymentAmount;

    const currencyMatches =
      latest !== null &&
      orderCurrency !== "" &&
      paymentCurrency !== "" &&
      orderCurrency === paymentCurrency;

    const hasPaidAttempt = paymentAttempts.some(
      (attempt) => normalizeStatus(attempt.payment_status) === "paid",
    );

    const paidAttemptCount = paymentAttempts.filter(
      (attempt) => normalizeStatus(attempt.payment_status) === "paid",
    ).length;

    // --------------------------------------------------------
    // 6. Detect genuine reconciliation conditions
    // --------------------------------------------------------

    let reconciliationRequired = false;
    let reconciliationReason: string | null = null;

    // Multiple paid attempts for the same order require investigation.
    if (paidAttemptCount > 1) {
      reconciliationRequired = true;
      reconciliationReason = "multiple_paid_attempts";
    }

    // The order is marked paid but there is no matching paid attempt.
    if (
      !reconciliationRequired &&
      orderPaymentStatus === "paid" &&
      latestPaymentStatus !== "paid"
    ) {
      reconciliationRequired = true;
      reconciliationReason = "order_paid_payment_not_paid";
    }

    // A payment attempt is paid but the order is not marked paid.
    if (
      !reconciliationRequired &&
      latestPaymentStatus === "paid" &&
      orderPaymentStatus !== "paid"
    ) {
      reconciliationRequired = true;
      reconciliationReason = "payment_paid_order_not_paid";
    }

    // Check amount and currency only where an attempt exists.
    if (
      !reconciliationRequired &&
      latest &&
      (!amountMatches || !currencyMatches)
    ) {
      reconciliationRequired = true;
      reconciliationReason = "payment_amount_or_currency_mismatch";
    }

    // A cancelled order with a successful payment needs investigation.
    if (
      !reconciliationRequired &&
      orderCancelled &&
      (
        orderPaymentStatus === "paid" ||
        latestPaymentStatus === "paid"
      )
    ) {
      reconciliationRequired = true;
      reconciliationReason = "paid_cancelled_order";
    }

    // --------------------------------------------------------
    // 7. Determine safe public payment status
    // --------------------------------------------------------

    let publicStatus: PaymentStatus;

    if (reconciliationRequired) {
      publicStatus = "unknown";
    } else if (
      orderPaymentStatus === "paid" &&
      latestPaymentStatus === "paid"
    ) {
      publicStatus = "paid";
    } else if (latest) {
      publicStatus = latestPaymentStatus;
    } else {
      publicStatus = "pending";
    }

    // Do not expose a receipt unless both records agree that payment
    // has been finalized and the amount/currency checks passed.
    const verifiedPaid =
      !reconciliationRequired &&
      !orderCancelled &&
      orderPaymentStatus === "paid" &&
      latestPaymentStatus === "paid" &&
      amountMatches &&
      currencyMatches &&
      Boolean(latest?.transaction_reference);

    const receiptNumber = verifiedPaid
      ? latest?.transaction_reference ?? null
      : null;

    const paidAt = verifiedPaid
      ? latest?.paid_at ?? null
      : null;

    // --------------------------------------------------------
    // 8. Determine whether customer can safely retry
    // --------------------------------------------------------

    const activeAttemptExists = paymentAttempts.some((attempt) => {
      const status = normalizeStatus(attempt.payment_status);

      return status === "pending" || status === "processing";
    });

    const canRetry =
      !orderCancelled &&
      !reconciliationRequired &&
      orderPaymentStatus !== "paid" &&
      !hasPaidAttempt &&
      !activeAttemptExists &&
      (
        !latest ||
        latestPaymentStatus === "failed" ||
        latestPaymentStatus === "cancelled" ||
        latestPaymentStatus === "unknown"
      );

    // --------------------------------------------------------
    // 9. Customer-facing message
    // --------------------------------------------------------

    const message = reconciliationRequired
      ? buildMessage("unknown", true, orderCancelled)
      : buildMessage(publicStatus, false, orderCancelled);

    // --------------------------------------------------------
    // 10. Return customer-safe response
    // --------------------------------------------------------

    return jsonResponse(
      {
        success: true,

        order: {
          id: order.id,
          order_number: order.order_number,
          order_status: order.order_status,
          payment_status: order.payment_status,
          currency: order.currency,
          total_amount: order.total_amount,
          created_at: order.created_at,
          updated_at: order.updated_at,
        },

        payment: {
          status: publicStatus,
          order_payment_status: orderPaymentStatus,
          latest_attempt_status: latestPaymentStatus,
          payment_method: latest?.payment_method ?? "mpesa",
          amount: latest?.amount ?? null,
          currency: latest?.currency ?? order.currency,
          receipt_number: receiptNumber,
          paid_at: paidAt,
          attempt_created_at: latest?.created_at ?? null,
          can_retry: canRetry,
          reconciliation_required: reconciliationRequired,
          reconciliation_reason: reconciliationReason,
          message,
        },

        checked_at: new Date().toISOString(),
      },
      200,
      origin,
    );
  } catch (error) {
    console.error(
      "Marketplace payment status error",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: "Unable to check payment status. Please try again.",
      },
      500,
      origin,
    );
  }
});
