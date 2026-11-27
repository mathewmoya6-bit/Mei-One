
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA PAYMENT STATUS API
//
// File:
// supabase/functions/marketplace-mpesa-status/index.ts
//
// Purpose:
// - Authenticate marketplace customers.
// - Verify order ownership.
// - Retrieve the latest M-Pesa payment attempt.
// - Return safe payment progress information.
// - Never initiate, approve, refund or modify a payment.
//
// Required deployment:
// Supabase Edge Function: marketplace-mpesa-status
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
  .map((value) => value.trim())
  .filter(Boolean);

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
// Response helper
// ---------------------------------------------------------------------------

function jsonResponse(
  body: unknown,
  status = 200,
  origin = "",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Pragma": "no-cache",
      "Vary": "Origin",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "authorization, apikey, content-type, x-client-info",
      ...(origin
        ? { "Access-Control-Allow-Origin": origin }
        : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// Configuration validation
// ---------------------------------------------------------------------------

function configurationIsValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_ANON_KEY &&
    SUPABASE_SERVICE_ROLE_KEY,
  );
}

// ---------------------------------------------------------------------------
// UUID validation
// ---------------------------------------------------------------------------

function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    .test(value);
}

// ---------------------------------------------------------------------------
// Payment status presentation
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
  const orderStatus = orderPaymentStatus.toLowerCase();
  const paymentStatus = latestPaymentStatus?.toLowerCase() ?? null;

  // A verified paid order is the final customer-facing state.
  // A mismatch is surfaced separately as a reconciliation warning.
  if (orderStatus === "paid") {
    return "paid";
  }

  if (paymentStatus === "paid") {
    return "reconciliation_required";
  }

  if (paymentStatus === "processing") {
    return "processing";
  }

  if (paymentStatus === "pending") {
    return "pending";
  }

  if (paymentStatus === "failed") {
    return "failed";
  }

  if (paymentStatus === "cancelled") {
    return "cancelled";
  }

  if (paymentStatus === "refunded") {
    return "refunded";
  }

  if (!paymentStatus || orderStatus === "unpaid") {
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
      return "The payment attempt was unsuccessful. You may try again after confirming your M-Pesa account has not been charged.";

    case "cancelled":
      return "The payment attempt was cancelled.";

    case "refunded":
      return "The payment has been recorded as refunded.";

    case "reconciliation_required":
      return "Your payment needs additional verification. Please contact MEI One support before trying again.";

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
  const origin = req.headers.get("origin") || "";

  // -------------------------------------------------------------------------
  // 1. CORS
  // -------------------------------------------------------------------------

  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return jsonResponse(
      {
        success: false,
        error: "Origin not allowed.",
      },
      403,
    );
  }

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...(origin
          ? { "Access-Control-Allow-Origin": origin }
          : {}),
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "authorization, apikey, content-type, x-client-info",
        "Vary": "Origin",
      },
    });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      {
        success: false,
        error: "Method not allowed.",
      },
      405,
      origin,
    );
  }

  // -------------------------------------------------------------------------
  // 2. Validate service configuration
  // -------------------------------------------------------------------------

  if (!configurationIsValid()) {
    console.error(
      "Marketplace payment status function is missing Supabase configuration.",
    );

    return jsonResponse(
      {
        success: false,
        error: "Payment status service is temporarily unavailable.",
      },
      503,
      origin,
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 3. Authenticate customer
    // -----------------------------------------------------------------------

    const authorization =
      req.headers.get("authorization") || "";

    const bearer = authorization.match(/^Bearer\s+(.+)$/i);

    if (!bearer) {
      return jsonResponse(
        {
          success: false,
          error: "Please sign in to check your payment.",
        },
        401,
        origin,
      );
    }

    const userClient = createClient(
      SUPABASE_URL,
      SUPABASE_ANON_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
        global: {
          headers: {
            Authorization: `Bearer ${bearer[1]}`,
          },
        },
      },
    );

    const { data: authData, error: authError } =
      await userClient.auth.getUser();

    if (authError || !authData.user) {
      return jsonResponse(
        {
          success: false,
          error: "Your session is invalid or has expired. Please sign in again.",
        },
        401,
        origin,
      );
    }

    const userId = authData.user.id;

    // -----------------------------------------------------------------------
    // 4. Validate request
    // -----------------------------------------------------------------------

    const contentLength = Number(
      req.headers.get("content-length") || 0,
    );

    if (contentLength > 8_192) {
      return jsonResponse(
        {
          success: false,
          error: "Request is too large.",
        },
        413,
        origin,
      );
    }

    const rawBody = await req.text();

    if (
      new TextEncoder().encode(rawBody).length > 8_192
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Request is too large.",
        },
        413,
        origin,
      );
    }

    let body: Record<string, unknown>;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse(
        {
          success: false,
          error: "Invalid JSON request.",
        },
        400,
        origin,
      );
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid request body.",
        },
        400,
        origin,
      );
    }

    const orderId = String(body.order_id || "").trim();

    if (!isValidUuid(orderId)) {
      return jsonResponse(
        {
          success: false,
          error: "A valid marketplace order ID is required.",
        },
        400,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 5. Verify order belongs to authenticated customer
    //
    // Never accept customer_user_id from the request body.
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
        "Marketplace order status lookup failed:",
        orderError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve order payment status.",
        },
        500,
        origin,
      );
    }

    if (!order) {
      // Do not disclose whether an order exists for another customer.
      return jsonResponse(
        {
          success: false,
          error: "Order not found.",
        },
        404,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 6. Retrieve latest M-Pesa attempt for this order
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
      .limit(1)
      .maybeSingle();

    if (paymentError) {
      console.error(
        "Marketplace payment lookup failed:",
        paymentError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve payment attempt.",
        },
        500,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 7. Validate order and payment amounts
    // -----------------------------------------------------------------------

    const orderAmount = Number(order.total_amount);

    if (
      !Number.isFinite(orderAmount) ||
      orderAmount < 0
    ) {
      console.error(
        "Invalid marketplace order amount:",
        order.id,
      );

      return jsonResponse(
        {
          success: false,
          error: "Order payment details require verification.",
        },
        500,
        origin,
      );
    }

    let amountMatches = true;

    if (payment) {
      const paymentAmount = Number(payment.amount);

      amountMatches =
        payment.currency === order.currency &&
        Number.isFinite(paymentAmount) &&
        paymentAmount === orderAmount;
    }

    // -----------------------------------------------------------------------
    // 8. Derive safe customer-facing status
    // -----------------------------------------------------------------------

    const rawOrderPaymentStatus =
      String(order.payment_status || "unpaid");

    const rawPaymentStatus = payment
      ? String(payment.payment_status || "")
      : null;

    let publicStatus = getPublicPaymentStatus(
      rawOrderPaymentStatus,
      rawPaymentStatus,
    );

    const reconciliationRequired =
      !amountMatches ||
      (
        rawOrderPaymentStatus.toLowerCase() === "paid" &&
        rawPaymentStatus !== "paid"
      ) ||
      (
        rawOrderPaymentStatus.toLowerCase() !== "paid" &&
        rawPaymentStatus === "paid"
      );

    if (reconciliationRequired) {
      publicStatus = "reconciliation_required";
    }

    // A cancelled order must not be presented as eligible for another
    // ordinary checkout attempt.
    const orderCancelled =
      String(order.order_status).toLowerCase() === "cancelled";

    if (
      orderCancelled &&
      publicStatus !== "paid" &&
      publicStatus !== "reconciliation_required"
    ) {
      publicStatus = "cancelled";
    }

    const canRetryPayment =
      !orderCancelled &&
      order.payment_status !== "paid" &&
      (
        publicStatus === "unpaid" ||
        publicStatus === "failed" ||
        publicStatus === "cancelled"
      );

    // -----------------------------------------------------------------------
    // 9. Return customer-safe result
    //
    // Do not return:
    // - CheckoutRequestID
    // - MerchantRequestID
    // - Daraja credentials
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
          currency: order.currency,
          total_amount: orderAmount,
          created_at: order.created_at,
          updated_at: order.updated_at,
        },
        payment: {
          status: publicStatus,
          order_payment_status: rawOrderPaymentStatus,
          latest_attempt_status: rawPaymentStatus,
          payment_method: payment?.payment_method ?? null,
          amount: payment ? Number(payment.amount) : null,
          currency: payment?.currency ?? order.currency,
          receipt_number:
            payment?.payment_status === "paid"
              ? payment.transaction_reference
              : null,
          paid_at:
            payment?.payment_status === "paid"
              ? payment.paid_at
              : null,
          attempt_created_at: payment?.created_at ?? null,
          can_retry: canRetryPayment,
          reconciliation_required: reconciliationRequired,
          message: getCustomerMessage(publicStatus),
        },
        checked_at: new Date().toISOString(),
      },
      200,
      origin,
    );
  } catch (error) {
    console.error(
      "Marketplace payment status error:",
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
