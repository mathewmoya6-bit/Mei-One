
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — AUTOMATED M-PESA RECONCILIATION
//
// File:
// supabase/functions/marketplace-mpesa-reconcile/index.ts
//
// Purpose:
// - Find stale marketplace M-Pesa payment attempts.
// - Query Safaricom using CheckoutRequestID.
// - Mark definitively failed attempts as failed.
// - Keep successful attempts awaiting File 21 callback verification.
// - Record reconciliation attempts for operational visibility.
//
// SECURITY:
// - Requires x-reconciliation-secret.
// - Uses Supabase service role only inside this server function.
// - Never exposes payment records or secrets to callers.
// ============================================================================

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";

const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const RECONCILIATION_SECRET =
  Deno.env.get("RECONCILIATION_SECRET") ?? "";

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

const API_BASE =
  MPESA_ENVIRONMENT === "sandbox"
    ? "https://sandbox.safaricom.co.ke"
    : "https://api.safaricom.co.ke";

// Reconciliation limits.
const MAX_BATCH_SIZE = 50;
const MIN_PAYMENT_AGE_MINUTES = 2;
const MIN_RETRY_INTERVAL_MINUTES = 5;

const OAUTH_TIMEOUT_MS = 15_000;
const QUERY_TIMEOUT_MS = 20_000;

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
// HTTP response
// ---------------------------------------------------------------------------

function response(
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
    },
  });
}

// ---------------------------------------------------------------------------
// Constant-time secret comparison
// ---------------------------------------------------------------------------

function constantTimeEqual(
  expected: string,
  supplied: string,
): boolean {
  const encoder = new TextEncoder();

  const a = encoder.encode(expected);
  const b = encoder.encode(supplied);

  let difference = a.length ^ b.length;

  const maxLength = Math.max(a.length, b.length);

  for (let i = 0; i < maxLength; i++) {
    difference |=
      (a[i] ?? 0) ^ (b[i] ?? 0);
  }

  return difference === 0;
}

// ---------------------------------------------------------------------------
// Configuration validation
// ---------------------------------------------------------------------------

function validateConfiguration(): string | null {
  const required: Record<string, string> = {
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    RECONCILIATION_SECRET,
    MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET,
    MPESA_PASSKEY,
  };

  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([key]) => key);

  if (missing.length > 0) {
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
// Daraja timestamp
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

// ---------------------------------------------------------------------------
// Daraja password
// ---------------------------------------------------------------------------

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
    const result = await fetch(
      `${API_BASE}/oauth/v1/generate?grant_type=client_credentials`,
      {
        method: "GET",
        headers: {
          Authorization: `Basic ${credentials}`,
        },
        signal: controller.signal,
      },
    );

    const data = await result.json().catch(() => ({}));

    if (!result.ok || !data.access_token) {
      console.error("Daraja OAuth failed:", {
        http_status: result.status,
        error_code: data?.errorCode ?? null,
      });

      throw new Error("Unable to authenticate with Safaricom.");
    }

    return String(data.access_token);
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Safaricom STK Query
// ---------------------------------------------------------------------------

interface QueryResult {
  responseCode: string;
  resultCode: string;
  resultDescription: string;
}

async function querySafaricom(
  checkoutRequestId: string,
  accessToken: string,
): Promise<QueryResult> {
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
    const result = await fetch(
      `${API_BASE}/mpesa/stkpushquery/v1/query`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
    );

    const data = await result.json().catch(() => ({}));

    if (!result.ok) {
      throw new Error(
        `Safaricom query HTTP ${result.status}`,
      );
    }

    return {
      responseCode: String(data.ResponseCode ?? ""),
      resultCode:
        data.ResultCode === undefined ||
        data.ResultCode === null
          ? ""
          : String(data.ResultCode),
      resultDescription: String(data.ResultDesc ?? ""),
    };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Payment record
// ---------------------------------------------------------------------------

interface PaymentRecord {
  id: string;
  user_id: string | null;
  marketplace_order_id: string;
  amount: number;
  currency: string;
  payment_status: string;
  external_reference: string;
  processing_fee_snapshot: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Load eligible payments
// ---------------------------------------------------------------------------

async function loadPayments(): Promise<PaymentRecord[]> {
  const now = Date.now();

  const minimumAge = new Date(
    now - MIN_PAYMENT_AGE_MINUTES * 60_000,
  ).toISOString();

  const retryCutoff = new Date(
    now - MIN_RETRY_INTERVAL_MINUTES * 60_000,
  ).toISOString();

  const { data, error } = await admin
    .from("payments")
    .select(
      [
        "id",
        "user_id",
        "marketplace_order_id",
        "amount",
        "currency",
        "payment_status",
        "external_reference",
        "processing_fee_snapshot",
        "created_at",
        "updated_at",
      ].join(","),
    )
    .eq("payment_method", "mpesa")
    .eq("payment_status", "processing")
    .not("marketplace_order_id", "is", null)
    .not("external_reference", "is", null)
    .lte("created_at", minimumAge)
    .lte("updated_at", retryCutoff)
    .order("updated_at", { ascending: true })
    .limit(MAX_BATCH_SIZE);

  if (error) {
    console.error(
      "Payment batch query failed:",
      error.message,
    );

    throw new Error("Unable to load reconciliation batch.");
  }

  return (data ?? []) as PaymentRecord[];
}

// ---------------------------------------------------------------------------
// Save reconciliation attempt
//
// Uses the existing processing_fee_snapshot JSON field so this file does
// not require another database migration.
//
// Existing snapshot fields are preserved.
// ---------------------------------------------------------------------------

async function recordAttempt(
  payment: PaymentRecord,
  details: {
    status: string;
    responseCode?: string;
    resultCode?: string;
    description?: string;
    error?: string;
  },
): Promise<void> {
  const existing =
    payment.processing_fee_snapshot &&
    typeof payment.processing_fee_snapshot === "object"
      ? payment.processing_fee_snapshot
      : {};

  const snapshot = {
    ...existing,
    reconciliation: {
      last_checked_at: new Date().toISOString(),
      status: details.status,
      response_code: details.responseCode ?? null,
      result_code: details.resultCode ?? null,
      result_description: details.description ?? null,
      error: details.error ?? null,
    },
  };

  const { error } = await admin
    .from("payments")
    .update({
      processing_fee_snapshot: snapshot,
    })
    .eq("id", payment.id)
    .eq("payment_status", "processing")
    .eq("external_reference", payment.external_reference);

  if (error) {
    console.error(
      "Could not record reconciliation attempt:",
      {
        payment_id: payment.id,
        error: error.message,
      },
    );
  }
}

// ---------------------------------------------------------------------------
// Mark definitively unsuccessful transaction
// ---------------------------------------------------------------------------

async function markFailed(
  payment: PaymentRecord,
  query: QueryResult,
): Promise<boolean> {
  const existing =
    payment.processing_fee_snapshot &&
    typeof payment.processing_fee_snapshot === "object"
      ? payment.processing_fee_snapshot
      : {};

  const snapshot = {
    ...existing,
    reconciliation: {
      last_checked_at: new Date().toISOString(),
      status: "verified_failed",
      response_code: query.responseCode,
      result_code: query.resultCode,
      result_description: query.resultDescription,
    },
  };

  const { data, error } = await admin
    .from("payments")
    .update({
      payment_status: "failed",
      processing_fee_snapshot: snapshot,
    })
    .eq("id", payment.id)
    .eq("payment_status", "processing")
    .eq("external_reference", payment.external_reference)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error(
      "Failed payment update error:",
      {
        payment_id: payment.id,
        error: error.message,
      },
    );

    return false;
  }

  // No updated row means another process may have resolved the payment.
  return Boolean(data);
}

// ---------------------------------------------------------------------------
// Verify associated order and amount
// ---------------------------------------------------------------------------

async function verifyOrder(payment: PaymentRecord): Promise<{
  valid: boolean;
  reason?: string;
}> {
  const { data: order, error } = await admin
    .from("marketplace_orders")
    .select(
      "id, total_amount, currency, payment_status, order_status",
    )
    .eq("id", payment.marketplace_order_id)
    .maybeSingle();

  if (error || !order) {
    return {
      valid: false,
      reason: "Associated order could not be verified.",
    };
  }

  if (
    payment.currency !== "KES" ||
    order.currency !== "KES"
  ) {
    return {
      valid: false,
      reason: "Payment or order currency is not KES.",
    };
  }

  const paymentAmount = Number(payment.amount);
  const orderAmount = Number(order.total_amount);

  if (
    !Number.isSafeInteger(paymentAmount) ||
    !Number.isSafeInteger(orderAmount) ||
    paymentAmount !== orderAmount
  ) {
    return {
      valid: false,
      reason: "Payment amount does not match order total.",
    };
  }

  if (order.order_status === "cancelled") {
    return {
      valid: false,
      reason: "Order is cancelled; manual reconciliation required.",
    };
  }

  if (order.payment_status === "paid") {
    return {
      valid: false,
      reason: "Order is already marked paid; investigate payment state.",
    };
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Reconcile one payment
// ---------------------------------------------------------------------------

type ReconcileOutcome =
  | "verified_failed"
  | "awaiting_callback"
  | "inconclusive"
  | "manual_review"
  | "error";

async function reconcilePayment(
  payment: PaymentRecord,
  accessToken: string,
): Promise<ReconcileOutcome> {
  try {
    const orderCheck = await verifyOrder(payment);

    if (!orderCheck.valid) {
      await recordAttempt(payment, {
        status: "manual_review",
        error: orderCheck.reason,
      });

      return "manual_review";
    }

    const query = await querySafaricom(
      payment.external_reference,
      accessToken,
    );

    // ResponseCode 0 means the query request was accepted.
    // ResultCode is the transaction result.

    if (
      query.responseCode !== "0" ||
      query.resultCode === ""
    ) {
      await recordAttempt(payment, {
        status: "inconclusive",
        responseCode: query.responseCode,
        resultCode: query.resultCode,
        description: query.resultDescription,
      });

      return "inconclusive";
    }

    // Successful STK Query:
    // Do not mark paid here. File 21 must receive and validate the callback
    // metadata, including M-Pesa receipt number and amount.

    if (query.resultCode === "0") {
      await recordAttempt(payment, {
        status: "awaiting_callback",
        responseCode: query.responseCode,
        resultCode: query.resultCode,
        description: query.resultDescription,
      });

      return "awaiting_callback";
    }

    // Nonzero result after an accepted query is treated as a terminal
    // unsuccessful STK transaction. The payment remains unpaid.

    const updated = await markFailed(payment, query);

    if (!updated) {
      return "error";
    }

    return "verified_failed";
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown reconciliation error.";

    console.error(
      "Payment reconciliation failed:",
      {
        payment_id: payment.id,
        error: message,
      },
    );

    await recordAttempt(payment, {
      status: "retry_required",
      error: message,
    });

    return "error";
  }
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return response(
      { success: false, error: "Method not allowed." },
      405,
    );
  }

  const configurationError = validateConfiguration();

  if (configurationError) {
    console.error(configurationError);

    return response(
      {
        success: false,
        error: "Reconciliation service is not configured.",
      },
      503,
    );
  }

  // -------------------------------------------------------------------------
  // 1. Authenticate scheduled invocation
  // -------------------------------------------------------------------------

  const suppliedSecret =
    req.headers.get("x-reconciliation-secret") ?? "";

  if (
    !suppliedSecret ||
    !constantTimeEqual(
      RECONCILIATION_SECRET,
      suppliedSecret,
    )
  ) {
    return response(
      { success: false, error: "Unauthorized." },
      401,
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 2. Load eligible payments
    // -----------------------------------------------------------------------

    const payments = await loadPayments();

    if (payments.length === 0) {
      return response({
        success: true,
        message: "No eligible payments require reconciliation.",
        processed: 0,
        verified_failed: 0,
        awaiting_callback: 0,
        inconclusive: 0,
        manual_review: 0,
        errors: 0,
      });
    }

    // -----------------------------------------------------------------------
    // 3. Obtain one OAuth token for this batch
    // -----------------------------------------------------------------------

    const accessToken = await getAccessToken();

    // -----------------------------------------------------------------------
    // 4. Reconcile sequentially to avoid unnecessary Daraja request bursts
    // -----------------------------------------------------------------------

    const summary = {
      processed: 0,
      verified_failed: 0,
      awaiting_callback: 0,
      inconclusive: 0,
      manual_review: 0,
      errors: 0,
    };

    for (const payment of payments) {
      const outcome = await reconcilePayment(
        payment,
        accessToken,
      );

      summary.processed++;

      switch (outcome) {
        case "verified_failed":
          summary.verified_failed++;
          break;

        case "awaiting_callback":
          summary.awaiting_callback++;
          break;

        case "inconclusive":
          summary.inconclusive++;
          break;

        case "manual_review":
          summary.manual_review++;
          break;

        case "error":
          summary.errors++;
          break;
      }
    }

    console.info("Marketplace reconciliation completed:", {
      ...summary,
      batch_size: payments.length,
      environment: MPESA_ENVIRONMENT,
    });

    return response({
      success: true,
      message: "Marketplace reconciliation batch completed.",
      ...summary,
    });
  } catch (error) {
    console.error(
      "Reconciliation service error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return response(
      {
        success: false,
        error: "Reconciliation batch could not be completed.",
      },
      500,
    );
  }
});
