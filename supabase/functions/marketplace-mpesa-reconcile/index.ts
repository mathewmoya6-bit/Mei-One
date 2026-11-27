
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA RECONCILIATION ENGINE
//
// File:
// supabase/functions/marketplace-mpesa-reconcile/index.ts
//
// Mode: VERIFICATION ONLY
//
// - Authenticates private reconciliation requests.
// - Finds eligible unresolved marketplace M-Pesa payments.
// - Checks order ownership, amount and currency.
// - Queries Safaricom Daraja STK status.
// - Never marks payments or orders as paid.
// - Never assumes STK Query success proves receipt ownership.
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

const RECONCILIATION_SECRET =
  Deno.env.get("RECONCILIATION_SECRET") ?? "";

const MAX_BATCH_SIZE = 50;
const DEFAULT_BATCH_SIZE = 20;
const MIN_AGE_MINUTES = 5;
const MAX_AGE_HOURS = 48;

const DARAJA_BASE_URL =
  MPESA_ENVIRONMENT === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface StkQueryResult {
  outcome: "success" | "unknown";
  resultCode: string | null;
  resultDescription: string | null;
}

interface PaymentRow {
  id: string;
  marketplace_order_id: string | null;
  user_id: string | null;
  amount: number | string;
  currency: string | null;
  payment_method: string | null;
  payment_status: string | null;
  external_reference: string | null;
  created_at: string;
}

interface ReconciliationResult {
  payment_id: string;
  order_id: string | null;
  outcome: string;
  action: string;
  reason?: string;
  daraja_result_code?: string | null;
}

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
      "Pragma": "no-cache",
    },
  });
}

function configurationIsValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_SERVICE_ROLE_KEY &&
    MPESA_CONSUMER_KEY &&
    MPESA_CONSUMER_SECRET &&
    MPESA_PASSKEY &&
    MPESA_SHORTCODE &&
    RECONCILIATION_SECRET.length >= 32 &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL) &&
    /^\d{5,7}$/.test(MPESA_SHORTCODE) &&
    ["production", "sandbox"].includes(MPESA_ENVIRONMENT)
  );
}

function isObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function safeNumber(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    value === ""
  ) {
    return null;
  }

  const result = Number(value);

  return Number.isFinite(result) ? result : null;
}

function amountsMatch(a: unknown, b: unknown): boolean {
  const left = safeNumber(a);
  const right = safeNumber(b);

  if (left === null || right === null) {
    return false;
  }

  return (
    Math.round(left * 100) ===
    Math.round(right * 100)
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);

  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);

  for (let i = 0; i < length; i++) {
    difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }

  return difference === 0;
}

// ---------------------------------------------------------------------------
// Safaricom timestamp
//
// Safaricom Daraja STK password timestamps use the local transaction
// time format YYYYMMDDHHmmss. Kenya uses Africa/Nairobi (UTC+3).
// ---------------------------------------------------------------------------

function getSafaricomTimestamp(): string {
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

function getStkPassword(timestamp: string): string {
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

  const response = await fetch(
    `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: "GET",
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
    typeof result.access_token !== "string" ||
    !result.access_token
  ) {
    throw new Error("Daraja did not return an access token.");
  }

  return result.access_token;
}

// ---------------------------------------------------------------------------
// Daraja STK Query
// ---------------------------------------------------------------------------

async function queryStkStatus(
  accessToken: string,
  checkoutRequestId: string,
): Promise<StkQueryResult> {
  const timestamp = getSafaricomTimestamp();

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
      outcome: "unknown",
      resultCode: null,
      resultDescription: "Daraja query was inconclusive.",
    };
  }

  const resultCode =
    result.ResultCode === undefined ||
    result.ResultCode === null
      ? null
      : String(result.ResultCode);

  const resultDescription =
    typeof result.ResultDesc === "string"
      ? result.ResultDesc
      : null;

  if (resultCode === "0") {
    return {
      outcome: "success",
      resultCode,
      resultDescription,
    };
  }

  // Do not infer a final customer payment failure from an arbitrary
  // non-zero result code or description. Treat it as inconclusive.
  return {
    outcome: "unknown",
    resultCode,
    resultDescription,
  };
}

// ---------------------------------------------------------------------------
// Request authorization
// ---------------------------------------------------------------------------

function isAuthorized(req: Request): boolean {
  const supplied =
    req.headers.get("x-reconciliation-secret") || "";

  if (!supplied || !RECONCILIATION_SECRET) {
    return false;
  }

  return constantTimeEqual(
    supplied,
    RECONCILIATION_SECRET,
  );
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

  if (!configurationIsValid()) {
    console.error(
      "Marketplace reconciliation configuration is incomplete.",
    );

    return jsonResponse(
      {
        success: false,
        error: "Reconciliation service is not configured.",
      },
      503,
    );
  }

  if (!isAuthorized(req)) {
    return jsonResponse(
      {
        success: false,
        error: "Unauthorized.",
      },
      401,
    );
  }

  // Create the privileged client only after validating configuration.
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

  try {
    // -----------------------------------------------------------------------
    // 1. Validate request body
    // -----------------------------------------------------------------------

    const rawBody = await req.text();

    if (new TextEncoder().encode(rawBody).length > 4096) {
      return jsonResponse(
        {
          success: false,
          error: "Request is too large.",
        },
        413,
      );
    }

    let body: Record<string, unknown> = {};

    if (rawBody.trim()) {
      let parsed: unknown;

      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return jsonResponse(
          {
            success: false,
            error: "Invalid JSON request body.",
          },
          400,
        );
      }

      if (!isObject(parsed)) {
        return jsonResponse(
          {
            success: false,
            error: "Invalid request body.",
          },
          400,
        );
      }

      body = parsed;
    }

    const requestedLimit = safeNumber(body.limit);

    const limit = Math.max(
      1,
      Math.min(
        MAX_BATCH_SIZE,
        Math.floor(requestedLimit ?? DEFAULT_BATCH_SIZE),
      ),
    );

    // -----------------------------------------------------------------------
    // 2. Find eligible unresolved M-Pesa attempts
    // -----------------------------------------------------------------------

    const oldestAllowed = new Date(
      Date.now() - MAX_AGE_HOURS * 60 * 60 * 1000,
    ).toISOString();

    const newestAllowed = new Date(
      Date.now() - MIN_AGE_MINUTES * 60 * 1000,
    ).toISOString();

    const { data, error: paymentError } = await admin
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
          "created_at",
        ].join(","),
      )
      .eq("payment_method", "mpesa")
      .eq("payment_status", "processing")
      .not("marketplace_order_id", "is", null)
      .not("external_reference", "is", null)
      .gte("created_at", oldestAllowed)
      .lte("created_at", newestAllowed)
      .order("created_at", { ascending: true })
      .limit(limit);

    if (paymentError) {
      console.error(
        "Marketplace reconciliation payment lookup failed:",
        paymentError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve unresolved payments.",
        },
        500,
      );
    }

    const payments = (data ?? []) as PaymentRow[];

    if (payments.length === 0) {
      return jsonResponse({
        success: true,
        mode: "verification_only",
        message: "No eligible unresolved marketplace payments found.",
        processed: 0,
        updated_records: 0,
        results: [],
        checked_at: new Date().toISOString(),
      });
    }

    // -----------------------------------------------------------------------
    // 3. Obtain one Daraja token for the batch
    // -----------------------------------------------------------------------

    const accessToken = await getAccessToken();

    // -----------------------------------------------------------------------
    // 4. Check each payment and its associated order
    // -----------------------------------------------------------------------

    const results: ReconciliationResult[] = [];

    for (const payment of payments) {
      const result: ReconciliationResult = {
        payment_id: payment.id,
        order_id: payment.marketplace_order_id,
        outcome: "unknown",
        action: "none",
      };

      try {
        const checkoutRequestId =
          String(payment.external_reference ?? "").trim();

        if (!checkoutRequestId) {
          result.reason = "Missing Daraja checkout reference.";
          results.push(result);
          continue;
        }

        if (!payment.user_id || !payment.marketplace_order_id) {
          result.reason =
            "Payment is missing its customer or marketplace order reference.";
          results.push(result);
          continue;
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
          result.outcome = "reconciliation_required";
          result.reason =
            "Order ownership or order lookup could not be verified.";
          results.push(result);
          continue;
        }

        // Never treat an already-paid order as an ordinary outstanding
        // transaction. This requires an audit, not automatic processing.
        if (order.payment_status === "paid") {
          result.outcome = "reconciliation_required";
          result.reason =
            "The order is already marked paid while this attempt remains processing.";
          result.action = "manual_review_required";
          results.push(result);
          continue;
        }

        if (
          ["cancelled", "canceled"].includes(
            String(order.order_status ?? "").toLowerCase(),
          )
        ) {
          result.outcome = "reconciliation_required";
          result.reason =
            "The marketplace order is cancelled.";
          result.action = "manual_review_required";
          results.push(result);
          continue;
        }

        if (
          String(payment.currency ?? "").toUpperCase() !== "KES" ||
          String(order.currency ?? "").toUpperCase() !== "KES"
        ) {
          result.outcome = "reconciliation_required";
          result.reason = "Payment or order currency is not KES.";
          results.push(result);
          continue;
        }

        if (!amountsMatch(payment.amount, order.total_amount)) {
          result.outcome = "reconciliation_required";
          result.reason =
            "Order and payment amount do not match.";
          results.push(result);
          continue;
        }

        // -------------------------------------------------------------------
        // 5. Query Safaricom
        // -------------------------------------------------------------------

        const daraja = await queryStkStatus(
          accessToken,
          checkoutRequestId,
        );

        result.daraja_result_code = daraja.resultCode;

        if (daraja.outcome === "success") {
          result.outcome =
            "daraja_success_requires_callback_verification";

          result.reason =
            "Daraja STK Query returned success. A genuine transaction receipt and matching callback evidence are still required.";

          result.action =
            "manual_or_callback_verification_required";
        } else {
          result.outcome = "pending_or_inconclusive";

          result.reason =
            "Daraja did not provide a conclusive successful result. No payment or order changes were made.";
        }
      } catch (error) {
        result.outcome = "unknown";

        result.reason =
          error instanceof Error
            ? error.message
            : "Unexpected reconciliation error.";
      }

      results.push(result);
    }

    // -----------------------------------------------------------------------
    // 6. Return verification results only
    // -----------------------------------------------------------------------

    return jsonResponse({
      success: true,
      mode: "verification_only",
      processed: results.length,
      updated_records: 0,
      results,
      checked_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      "Marketplace reconciliation error:",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: "Marketplace payment reconciliation failed.",
      },
      500,
    );
  }
});
