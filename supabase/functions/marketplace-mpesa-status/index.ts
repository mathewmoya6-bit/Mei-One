
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA PAYMENT STATUS API
//
// File:
// supabase/functions/marketplace-mpesa-status/index.ts
//
// Responsibilities:
// - Authenticate the customer.
// - Verify marketplace order ownership.
// - Retrieve the latest M-Pesa payment attempt.
// - Verify order/payment status, amount and currency.
// - Return a safe response for the customer payment-status page.
//
// This endpoint is READ-ONLY.
// It does not initiate, approve, refund or modify payments.
// ============================================================================

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const ALLOWED_ORIGINS = (
  Deno.env.get("ALLOWED_ORIGINS") || "https://mei-one.com"
)
  .split(",")
  .map((value) => value.trim().replace(/\/+$/, ""))
  .filter(Boolean);

function configurationIsValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_ANON_KEY &&
    SUPABASE_SERVICE_ROLE_KEY &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL),
  );
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function jsonResponse(
  body: unknown,
  status = 200,
  origin = "",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      "Pragma": "no-cache",
      "Expires": "0",
      "Vary": "Origin",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "authorization, apikey, content-type, x-client-info",
      ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
    },
  });
}

function errorResponse(
  message: string,
  status: number,
  origin: string,
): Response {
  return jsonResponse(
    {
      success: false,
      error: message,
    },
    status,
    origin,
  );
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);
}

function normalizeStatus(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function isValidAmount(value: unknown): boolean {
  const amount = Number(value);

  return Number.isFinite(amount) && amount >= 0;
}

// ---------------------------------------------------------------------------
// Public payment statuses
// ---------------------------------------------------------------------------

type PublicPaymentStatus =
  | "unpaid"
  | "pending"
  | "processing"
  | "paid"
  | "failed"
  | "cancelled"
  | "refunded"
  | "reconciliation_required"
  | "unknown";

function getPublicPaymentStatus(
  orderPaymentStatus: string,
  latestPaymentStatus: string | null,
): PublicPaymentStatus {
  const orderStatus = normalizeStatus(orderPaymentStatus);
  const paymentStatus = normalizeStatus(latestPaymentStatus);

  // The caller separately verifies amount and currency.
  // Both records must agree before "paid" can be returned.
  if (orderStatus === "paid" && paymentStatus === "paid") {
    return "paid";
  }

  if (paymentStatus === "paid" || orderStatus === "paid") {
    return "reconciliation_required";
  }

  switch (paymentStatus) {
    case "processing":
      return "processing";

    case "pending":
      return "pending";

    case "failed":
      return "failed";

    case "cancelled":
      return "cancelled";

    case "refunded":
      return "refunded";

    case "":
      return orderStatus === "unpaid" || orderStatus === ""
        ? "unpaid"
        : "unknown";

    default:
      break;
  }

  if (orderStatus === "unpaid") {
    return "unpaid";
  }

  return "unknown";
}

function getCustomerMessage(
  status: PublicPaymentStatus,
): string {
  switch (status) {
    case "paid":
      return "Your payment has been confirmed.";

    case "processing":
      return "Your M-Pesa payment is being processed. Please wait for confirmation.";

    case "pending":
      return "Your payment attempt is awaiting processing.";

    case "failed":
      return "The payment attempt was unsuccessful. Please confirm your M-Pesa account has not been charged before trying again.";

    case "cancelled":
      return "The payment attempt was cancelled.";

    case "refunded":
      return "The payment has been recorded as refunded.";

    case "reconciliation_required":
      return "Your payment requires additional verification. Please contact MEI One support before trying again.";

    case "unpaid":
      return "This order has not yet been paid.";

    default:
      return "The payment status is currently unavailable. Please try again.";
  }
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  const requestOrigin = req.headers.get("origin") || "";
  const normalizedOrigin = requestOrigin.replace(/\/+$/, "");

  // -------------------------------------------------------------------------
  // 1. CORS
  // -------------------------------------------------------------------------

  if (
    requestOrigin &&
    !ALLOWED_ORIGINS.includes(normalizedOrigin)
  ) {
    return errorResponse("Origin not allowed.", 403, "");
  }

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...(requestOrigin
          ? { "Access-Control-Allow-Origin": normalizedOrigin }
          : {}),
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "authorization, apikey, content-type, x-client-info",
        "Access-Control-Max-Age": "86400",
        "Vary": "Origin",
      },
    });
  }

  if (req.method !== "POST") {
    return errorResponse(
      "Method not allowed.",
      405,
      normalizedOrigin,
    );
  }

  // -------------------------------------------------------------------------
  // 2. Validate server configuration
  // -------------------------------------------------------------------------

  if (!configurationIsValid()) {
    console.error(
      "Marketplace payment status: missing or invalid Supabase configuration.",
    );

    return errorResponse(
      "Payment status service is temporarily unavailable.",
      503,
      normalizedOrigin,
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 3. Authenticate customer
    // -----------------------------------------------------------------------

    const authorization =
      req.headers.get("authorization") || "";

    const bearer = authorization.match(/^Bearer\s+(.+)$/i);

    if (!bearer || !bearer[1].trim()) {
      return errorResponse(
        "Please sign in to check your payment.",
        401,
        normalizedOrigin,
      );
    }

    const accessToken = bearer[1].trim();

    const userClient = createClient(
      SUPABASE_URL,
      SUPABASE_ANON_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
        global: {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        },
      },
    );

    const { data: authData, error: authError } =
      await userClient.auth.getUser(accessToken);

    if (authError || !authData.user) {
      return errorResponse(
        "Your session is invalid or has expired. Please sign in again.",
        401,
        normalizedOrigin,
      );
    }

    const userId = authData.user.id;

    // -----------------------------------------------------------------------
    // 4. Validate request body
    // -----------------------------------------------------------------------

    const contentLength = Number(
      req.headers.get("content-length") || 0,
    );

    if (
      Number.isFinite(contentLength) &&
      contentLength > 8192
    ) {
      return errorResponse(
        "Request is too large.",
        413,
        normalizedOrigin,
      );
    }

    const rawBody = await req.text();

    if (
      new TextEncoder().encode(rawBody).length > 8192
    ) {
      return errorResponse(
        "Request is too large.",
        413,
        normalizedOrigin,
      );
    }

    let body: Record<string, unknown>;

    try {
      const parsed: unknown = JSON.parse(rawBody);

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return errorResponse(
          "Invalid request body.",
          400,
          normalizedOrigin,
        );
      }

      body = parsed as Record<string, unknown>;
    } catch {
      return errorResponse(
        "Invalid JSON request.",
        400,
        normalizedOrigin,
      );
    }

    const orderId = String(body.order_id ?? "").trim();

    if (!isValidUuid(orderId)) {
      return errorResponse(
        "A valid marketplace order ID is required.",
        400,
        normalizedOrigin,
      );
    }

    // -----------------------------------------------------------------------
    // 5. Create privileged read-only lookup client
    //
    // Service role is used only inside this server-side function.
    // Never return this key or expose it to the browser.
    // -----------------------------------------------------------------------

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

    // -----------------------------------------------------------------------
    // 6. Verify order ownership
    //
    // Customer identity comes from the verified access token.
    // Never trust customer_user_id supplied in the request.
    // -----------------------------------------------------------------------

    const { data: order, error: orderError } = await admin
      .from("marketplace_orders")
      .select(
        [
          "id",
          "order_number",
          "customer_user_id",
          "total_amount",
          "currency",
          "payment_status",
          "order_status",
          "created_at",
          "updated_at",
        ].join(","),
      )
      .eq("id", orderId)
      .eq("customer_user_id", userId)
      .maybeSingle();

    if (orderError) {
      console.error(
        "Marketplace order lookup failed:",
        orderError.message,
      );

      return errorResponse(
        "Unable to retrieve order payment status.",
        500,
        normalizedOrigin,
      );
    }

    if (!order) {
      // Do not disclose whether another customer's order exists.
      return errorResponse(
        "Order not found.",
        404,
        normalizedOrigin,
      );
    }

    // -----------------------------------------------------------------------
    // 7. Retrieve latest M-Pesa payment attempt
    // -----------------------------------------------------------------------

    const { data: payment, error: paymentError } = await admin
      .from("payments")
      .select(
        [
          "id",
          "amount",
          "currency",
          "payment_method",
          "payment_status",
          "transaction_reference",
          "paid_at",
          "created_at",
          "updated_at",
        ].join(","),
      )
      .eq("marketplace_order_id", order.id)
      .eq("user_id", userId)
      .eq("payment_method", "mpesa")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (paymentError) {
      console.error(
        "Marketplace payment lookup failed:",
        paymentError.message,
      );

      return errorResponse(
        "Unable to retrieve payment attempt.",
        500,
        normalizedOrigin,
      );
    }

    // -----------------------------------------------------------------------
    // 8. Verify amount and currency
    // -----------------------------------------------------------------------

    const orderAmount = Number(order.total_amount);

    if (
      !isValidAmount(order.total_amount) ||
      !String(order.currency ?? "").trim()
    ) {
      console.error(
        "Marketplace order has invalid payment details:",
        order.id,
      );

      return errorResponse(
        "Order payment details require verification.",
        500,
        normalizedOrigin,
      );
    }

    const orderCurrency = String(order.currency).trim().toUpperCase();

    let amountMatches = false;

    if (payment) {
      const paymentAmount = Number(payment.amount);
      const paymentCurrency = String(
        payment.currency ?? "",
      ).trim().toUpperCase();

      amountMatches =
        Number.isFinite(paymentAmount) &&
        paymentAmount >= 0 &&
        paymentAmount === orderAmount &&
        paymentCurrency === orderCurrency;
    }

    // -----------------------------------------------------------------------
    // 9. Derive verified customer-facing payment status
    // -----------------------------------------------------------------------

    const rawOrderPaymentStatus = normalizeStatus(
      order.payment_status,
    );

    const rawPaymentStatus = payment
      ? normalizeStatus(payment.payment_status)
      : null;

    let publicStatus = getPublicPaymentStatus(
      rawOrderPaymentStatus,
      rawPaymentStatus,
    );

    // A payment can only be reported as paid when:
    // - The order is marked paid.
    // - The latest M-Pesa attempt is marked paid.
    // - The amount matches.
    // - The currency matches.
    //
    // Any mismatch fails closed and requires reconciliation.

    const reconciliationRequired =
      !payment ||
      !amountMatches ||
      rawOrderPaymentStatus !== "paid" ||
      rawPaymentStatus !== "paid";

    if (reconciliationRequired) {
      if (
        rawOrderPaymentStatus === "paid" ||
        rawPaymentStatus === "paid" ||
        (payment && !amountMatches)
      ) {
        publicStatus = "reconciliation_required";
      }
    }

    // -----------------------------------------------------------------------
    // 10. Handle cancelled orders
    // -----------------------------------------------------------------------

    const orderCancelled =
      normalizeStatus(order.order_status) === "cancelled";

    if (
      orderCancelled &&
      publicStatus !== "paid" &&
      publicStatus !== "reconciliation_required"
    ) {
      publicStatus = "cancelled";
    }

    // -----------------------------------------------------------------------
    // 11. Determine whether another payment attempt is permitted
    // -----------------------------------------------------------------------

    const canRetryPayment =
      !orderCancelled &&
      rawOrderPaymentStatus !== "paid" &&
      !reconciliationRequired &&
      (
        publicStatus === "unpaid" ||
        publicStatus === "failed" ||
        publicStatus === "cancelled"
      );

    // -----------------------------------------------------------------------
    // 12. Receipt visibility
    //
    // Receipt and paid timestamp are returned only when the entire
    // payment verification has succeeded.
    // -----------------------------------------------------------------------

    const verifiedPaid = publicStatus === "paid" &&
      !reconciliationRequired &&
      !orderCancelled;

    const receiptNumber = verifiedPaid
      ? payment?.transaction_reference ?? null
      : null;

    const paidAt = verifiedPaid
      ? payment?.paid_at ?? null
      : null;

    // -----------------------------------------------------------------------
    // 13. Return safe customer response
    //
    // Deliberately excludes:
    // - Daraja credentials
    // - CheckoutRequestID
    // - MerchantRequestID
    // - Service-role credentials
    // - Internal payment snapshots
    // - Database error details
    // -----------------------------------------------------------------------

    return jsonResponse(
      {
        success: true,

        order: {
          id: order.id,
          order_number: order.order_number,
          order_status: order.order_status,

          // File 27 uses this field to verify payment before
          // clearing the customer's shopping cart.
          payment_status: rawOrderPaymentStatus,

          currency: order.currency,
          total_amount: orderAmount,
          created_at: order.created_at,
          updated_at: order.updated_at,
        },

        payment: {
          // This is "paid" only after all verification checks pass.
          status: verifiedPaid
            ? "paid"
            : publicStatus,

          order_payment_status: rawOrderPaymentStatus,
          latest_attempt_status: rawPaymentStatus,

          payment_method: payment?.payment_method ?? null,

          amount: payment && isValidAmount(payment.amount)
            ? Number(payment.amount)
            : null,

          currency: payment?.currency ?? order.currency,

          receipt_number: receiptNumber,
          paid_at: paidAt,

          attempt_created_at: payment?.created_at ?? null,

          can_retry: canRetryPayment,

          reconciliation_required:
            reconciliationRequired,

          message: getCustomerMessage(
            verifiedPaid ? "paid" : publicStatus,
          ),
        },

        checked_at: new Date().toISOString(),
      },
      200,
      normalizedOrigin,
    );
  } catch (error) {
    console.error(
      "Marketplace payment status error:",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return errorResponse(
      "Unable to check payment status. Please try again.",
      500,
      normalizedOrigin,
    );
  }
});
