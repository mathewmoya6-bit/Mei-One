
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA RECONCILIATION ENGINE
//
// File:
// supabase/functions/marketplace-mpesa-reconcile/index.ts
//
// Purpose:
// - Authenticate scheduled reconciliation requests using a private secret.
// - Find stale marketplace M-Pesa payment attempts.
// - Query Safaricom Daraja STK status.
// - Verify amount and transaction identity.
// - Never treat an inconclusive result as successful.
// - Avoid automatically marking an order paid.
//
// IMPORTANT:
// This implementation is intentionally verification-only.
// It does not update payments or marketplace orders.
// A verified success is returned for controlled downstream processing.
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

const MPESA_TRANSACTION_TYPE =
  Deno.env.get("MPESA_TRANSACTION_TYPE") ?? "";

const RECONCILIATION_SECRET =
  Deno.env.get("RECONCILIATION_SECRET") ?? "";

const MAX_BATCH_SIZE = 50;
const MIN_AGE_MINUTES = 5;
const MAX_AGE_HOURS = 48;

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
// Daraja endpoints
// ---------------------------------------------------------------------------

const DARAJA_BASE_URL =
  MPESA_ENVIRONMENT === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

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
    MPESA_TRANSACTION_TYPE &&
    RECONCILIATION_SECRET &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL) &&
    ["production", "sandbox"].includes(MPESA_ENVIRONMENT),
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

function normalizePhone(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");

  if (/^2547\d{8}$/.test(digits)) return digits;
  if (/^2541\d{8}$/.test(digits)) return digits;
  if (/^07\d{8}$/.test(digits)) return `254${digits.slice(1)}`;
  if (/^01\d{8}$/.test(digits)) return `254${digits.slice(1)}`;
  if (/^7\d{8}$/.test(digits)) return `254${digits}`;
  if (/^1\d{8}$/.test(digits)) return `254${digits}`;

  return null;
}

function safeNumber(value: unknown): number | null {
  const result = Number(value);

  return Number.isFinite(result) ? result : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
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
// STK password
// ---------------------------------------------------------------------------

function getTimestamp(): string {
  const date = new Date();

  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
    String(date.getUTCHours()).padStart(2, "0"),
    String(date.getUTCMinutes()).padStart(2, "0"),
    String(date.getUTCSeconds()).padStart(2, "0"),
  ].join("");
}

function getStkPassword(timestamp: string): string {
  return btoa(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );
}

// ---------------------------------------------------------------------------
// Daraja STK Query
// ---------------------------------------------------------------------------

interface StkQueryResult {
  outcome:
    | "success"
    | "failed"
    | "pending"
    | "unknown";

  resultCode: string | null;
  resultDescription: string | null;
}

async function queryStkStatus(
  accessToken: string,
  checkoutRequestId: string,
): Promise<StkQueryResult> {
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

  // A non-zero ResultCode is not automatically proof of a failed
  // customer transaction. Only explicitly recognized terminal
  // results may be treated as failures.
  //
  // Daraja may return transient errors for requests that are not
  // yet available for querying. Such responses remain inconclusive.

  const description = (resultDescription || "").toLowerCase();

  const terminalFailure =
    description.includes("cancelled by user") ||
    description.includes("request cancelled") ||
    description.includes("insufficient funds") ||
    description.includes("invalid account");

  if (terminalFailure) {
    return {
      outcome: "failed",
      resultCode,
      resultDescription,
    };
  }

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

  try {
    // -----------------------------------------------------------------------
    // 1. Validate optional batch size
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
      const parsed: unknown = JSON.parse(rawBody);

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

    const requestedLimit = safeNumber(body.limit) ?? 20;

    const limit = Math.max(
      1,
      Math.min(MAX_BATCH_SIZE, Math.floor(requestedLimit)),
    );

    // -----------------------------------------------------------------------
    // 2. Find stale unresolved M-Pesa payment attempts
    //
    // Never reconcile records outside the configured age window.
    // -----------------------------------------------------------------------

    const oldestAllowed = new Date(
      Date.now() - MAX_AGE_HOURS * 60 * 60 * 1000,
    ).toISOString();

    const newestAllowed = new Date(
      Date.now() - MIN_AGE_MINUTES * 60 * 1000,
    ).toISOString();

    const { data: payments, error: paymentError } =
      await admin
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

    if (!payments || payments.length === 0) {
      return jsonResponse({
        success: true,
        message: "No eligible unresolved marketplace payments found.",
        processed: 0,
        results: [],
        checked_at: new Date().toISOString(),
      });
    }

    // -----------------------------------------------------------------------
    // 3. Obtain Daraja access token once per batch
    // -----------------------------------------------------------------------

    const accessToken = await getAccessToken();

    // -----------------------------------------------------------------------
    // 4. Verify each payment against its order and Daraja
    // -----------------------------------------------------------------------

    const results: Array<Record<string, unknown>> = [];

    for (const payment of payments) {
      const result: Record<string, unknown> = {
        payment_id: payment.id,
        order_id: payment.marketplace_order_id,
        outcome: "unknown",
        action: "none",
      };

      try {
        const checkoutRequestId =
          String(payment.external_reference ?? "").trim();

        if (!checkoutRequestId) {
          result.outcome = "unknown";
          result.reason = "Missing Daraja checkout reference.";
          results.push(result);
          continue;
        }

        const { data: order, error: orderError } = await admin
          .from("marketplace_orders")
          .select(
            "id,customer_user_id,total_amount,currency,payment_status,order_status",
          )
          .eq("id", payment.marketplace_order_id)
          .eq("customer_user_id", payment.user_id)
          .maybeSingle();

        if (orderError || !order) {
          result.outcome = "unknown";
          result.reason = "Order ownership or order lookup could not be verified.";
          results.push(result);
          continue;
        }

        const orderAmount = Number(order.total_amount);
        const paymentAmount = Number(payment.amount);

        const amountMatches =
          Number.isFinite(orderAmount) &&
          Number.isFinite(paymentAmount) &&
          orderAmount === paymentAmount;

        const currencyMatches =
          String(order.currency ?? "").toUpperCase() ===
          String(payment.currency ?? "").toUpperCase();

        if (!amountMatches || !currencyMatches) {
          result.outcome = "reconciliation_required";
          result.reason = "Order and payment amount or currency mismatch.";
          results.push(result);
          continue;
        }

        const daraja = await queryStkStatus(
          accessToken,
          checkoutRequestId,
        );

        if (daraja.outcome === "success") {
          result.outcome = "daraja_success_requires_callback_verification";
          result.reason =
            "Daraja STK Query returned success. Verify the callback transaction details and receipt before updating the order.";
          result.action = "manual_or_callback_verification_required";
        } else if (daraja.outcome === "failed") {
          result.outcome = "daraja_terminal_failure";
          result.reason =
            "Daraja returned a recognized terminal failure. Verify transaction history before any database update.";
          result.action = "manual_review_required";
        } else {
          result.outcome = "pending_or_inconclusive";
          result.reason =
            "Daraja did not provide a conclusive terminal result.";
        }

        result.daraja_result_code = daraja.resultCode;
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
    // 5. Return verification results
    //
    // No payment or order records have been modified.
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
