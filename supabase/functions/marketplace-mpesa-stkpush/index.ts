import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — PRODUCTION M-PESA STK PUSH
// Daraja application: Prod-mei-press-enterprise-2-1659510120
// Shortcode: 4095377
// Website: https://mei-one.com
// ============================================================================

// ---------------------------------------------------------------------------
// Environment configuration
// ---------------------------------------------------------------------------

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MPESA_APP_NAME = "Prod-mei-press-enterprise-2-1659510120";

const MPESA_SHORTCODE = Deno.env.get("MPESA_SHORTCODE") || "4095377";
const MPESA_CONSUMER_KEY = Deno.env.get("MPESA_CONSUMER_KEY") ?? "";
const MPESA_CONSUMER_SECRET = Deno.env.get("MPESA_CONSUMER_SECRET") ?? "";
const MPESA_PASSKEY = Deno.env.get("MPESA_PASSKEY") ?? "";

const MPESA_CALLBACK_URL = Deno.env.get("MPESA_CALLBACK_URL") ?? "";

const MPESA_ENVIRONMENT =
  Deno.env.get("MPESA_ENVIRONMENT") || "production";

// Explicitly configure this after confirming PayBill versus Till.
const MPESA_TRANSACTION_TYPE =
  Deno.env.get("MPESA_TRANSACTION_TYPE") || "CustomerPayBillOnline";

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

const MAX_REQUEST_BYTES = 16_384;
const OAUTH_TIMEOUT_MS = 15_000;
const STK_TIMEOUT_MS = 20_000;

// ---------------------------------------------------------------------------
// Supabase administrative client
// ---------------------------------------------------------------------------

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
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "authorization, apikey, content-type, x-client-info",
      "Vary": "Origin",
      ...(origin
        ? { "Access-Control-Allow-Origin": origin }
        : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// Configuration validation
// ---------------------------------------------------------------------------

function missingConfiguration(): string[] {
  const required: Record<string, string> = {
    SUPABASE_URL,
    SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY,
    MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET,
    MPESA_PASSKEY,
    MPESA_CALLBACK_URL,
    MPESA_TRANSACTION_TYPE,
  };

  return Object.entries(required)
    .filter(([, value]) => !value)
    .map(([key]) => key);
}

function validateConfiguration(): string | null {
  if (
    MPESA_ENVIRONMENT !== "production" &&
    MPESA_ENVIRONMENT !== "sandbox"
  ) {
    return "Invalid M-Pesa environment.";
  }

  if (!/^\d{5,7}$/.test(MPESA_SHORTCODE)) {
    return "Invalid M-Pesa shortcode configuration.";
  }

  if (
    MPESA_TRANSACTION_TYPE !== "CustomerPayBillOnline" &&
    MPESA_TRANSACTION_TYPE !== "CustomerBuyGoodsOnline"
  ) {
    return "Invalid M-Pesa transaction type.";
  }

  if (!ALLOWED_ORIGINS.includes("https://mei-one.com")) {
    return "Production website origin is not allowlisted.";
  }

  try {
    const callback = new URL(MPESA_CALLBACK_URL);

    if (
      callback.protocol !== "https:" ||
      callback.hostname !== "tsvejnzxrxrrecgquxbq.supabase.co" ||
      callback.pathname !==
        "/functions/v1/marketplace-mpesa-callback"
    ) {
      return "Invalid production M-Pesa callback URL.";
    }
  } catch {
    return "Invalid M-Pesa callback URL.";
  }

  return null;
}

// ---------------------------------------------------------------------------
// Phone number normalization
// ---------------------------------------------------------------------------

function normalizePhone(value: string): string | null {
  let phone = value.replace(/\D/g, "");

  if (phone.startsWith("00254") && phone.length === 14) {
    phone = phone.slice(2);
  } else if (phone.startsWith("0") && phone.length === 10) {
    phone = `254${phone.slice(1)}`;
  } else if (
    (phone.startsWith("7") || phone.startsWith("1")) &&
    phone.length === 9
  ) {
    phone = `254${phone}`;
  }

  return /^254[71]\d{8}$/.test(phone) ? phone : null;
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

function encodeBase64(value: string): string {
  return btoa(value);
}

function generatePassword(timestamp: string): string {
  return encodeBase64(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );
}

// ---------------------------------------------------------------------------
// Daraja OAuth
// ---------------------------------------------------------------------------

async function getAccessToken(): Promise<string> {
  const credentials = encodeBase64(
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
      console.error("Daraja OAuth rejected:", {
        http_status: result.status,
        error_code: data?.errorCode ?? null,
      });

      throw new Error("Daraja authentication failed.");
    }

    return String(data.access_token);
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Database: check outstanding payment
// ---------------------------------------------------------------------------

async function findExistingPayment(orderId: string) {
  return await admin
    .from("payments")
    .select("id, payment_status, external_reference")
    .eq("marketplace_order_id", orderId)
    .in("payment_status", ["pending", "processing"])
    .limit(1)
    .maybeSingle();
}

// ---------------------------------------------------------------------------
// Database: mark definitive rejection
// ---------------------------------------------------------------------------

async function markPaymentFailed(paymentId: string): Promise<void> {
  const { error } = await admin
    .from("payments")
    .update({
      payment_status: "failed",
    })
    .eq("id", paymentId)
    .eq("payment_status", "processing");

  if (error) {
    console.error(
      "Could not mark rejected payment failed:",
      error.message,
    );
  }
}

// ---------------------------------------------------------------------------
// Main request handler
// ---------------------------------------------------------------------------

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") || "";

  // CORS origin restriction.
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return jsonResponse(
      { success: false, error: "Origin not allowed." },
      403,
    );
  }

  // Browser preflight.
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
      { success: false, error: "Method not allowed." },
      405,
      origin,
    );
  }

  // Validate secrets and production configuration.
  const missing = missingConfiguration();

  if (missing.length > 0) {
    return jsonResponse(
      {
        success: false,
        error: "M-Pesa service configuration is incomplete.",
        missing_environment_variables: missing,
      },
      503,
      origin,
    );
  }

  const configurationError = validateConfiguration();

  if (configurationError) {
    return jsonResponse(
      {
        success: false,
        error: configurationError,
      },
      503,
      origin,
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 1. Authenticate customer
    // -----------------------------------------------------------------------

    const authorization = req.headers.get("authorization") || "";
    const bearer = authorization.match(/^Bearer\s+(.+)$/i);

    if (!bearer) {
      return jsonResponse(
        { success: false, error: "Authentication required." },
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
          error: "Invalid or expired customer session.",
        },
        401,
        origin,
      );
    }

    const user = authData.user;

    // -----------------------------------------------------------------------
    // 2. Validate request body
    // -----------------------------------------------------------------------

    const contentLength = Number(
      req.headers.get("content-length") || 0,
    );

    if (contentLength > MAX_REQUEST_BYTES) {
      return jsonResponse(
        { success: false, error: "Request is too large." },
        413,
        origin,
      );
    }

    const rawBody = await req.text();

    if (new TextEncoder().encode(rawBody).length > MAX_REQUEST_BYTES) {
      return jsonResponse(
        { success: false, error: "Request is too large." },
        413,
        origin,
      );
    }

    let body: Record<string, unknown>;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse(
        { success: false, error: "Invalid JSON request." },
        400,
        origin,
      );
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse(
        { success: false, error: "Invalid request body." },
        400,
        origin,
      );
    }

    const orderId = String(body.order_id || "").trim();
    const phone = normalizePhone(
      String(body.phone_number || ""),
    );

    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(orderId)) {
      return jsonResponse(
        { success: false, error: "Valid order ID is required." },
        400,
        origin,
      );
    }

    if (!phone) {
      return jsonResponse(
        {
          success: false,
          error: "Enter a valid Kenyan M-Pesa phone number.",
        },
        400,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 3. Verify customer order ownership
    // -----------------------------------------------------------------------

    const { data: order, error: orderError } = await admin
      .from("marketplace_orders")
      .select(
        "id, order_number, customer_user_id, total_amount, currency, payment_status, order_status",
      )
      .eq("id", orderId)
      .eq("customer_user_id", user.id)
      .maybeSingle();

    if (orderError) {
      console.error("Order lookup failed:", orderError.message);

      return jsonResponse(
        { success: false, error: "Unable to verify the order." },
        500,
        origin,
      );
    }

    if (!order) {
      return jsonResponse(
        { success: false, error: "Order not found." },
        404,
        origin,
      );
    }

    if (order.currency !== "KES") {
      return jsonResponse(
        {
          success: false,
          error: "M-Pesa payments require a KES order.",
        },
        400,
        origin,
      );
    }

    if (order.payment_status === "paid") {
      return jsonResponse(
        { success: false, error: "This order has already been paid." },
        409,
        origin,
      );
    }

    if (order.order_status === "cancelled") {
      return jsonResponse(
        { success: false, error: "This order has been cancelled." },
        409,
        origin,
      );
    }

    const amount = Number(order.total_amount);

    if (
      !Number.isSafeInteger(amount) ||
      amount < 1
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Order total must be a whole KES amount greater than zero.",
        },
        400,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 4. Check existing active payment
    // -----------------------------------------------------------------------

    const { data: existing, error: existingError } =
      await findExistingPayment(order.id);

    if (existingError) {
      console.error(
        "Existing payment check failed:",
        existingError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to verify previous payment attempts.",
        },
        500,
        origin,
      );
    }

    if (existing) {
      return jsonResponse(
        {
          success: false,
          error: "An M-Pesa payment attempt is already in progress.",
          payment_id: existing.id,
          payment_status: existing.payment_status,
        },
        409,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 5. Authenticate with Safaricom before inserting payment
    // -----------------------------------------------------------------------

    const accessToken = await getAccessToken();

    // -----------------------------------------------------------------------
    // 6. Create payment attempt
    //
    // IMPORTANT:
    // A unique partial index is required on marketplace_order_id for
    // payment_status IN ('pending', 'processing').
    // This closes the concurrent-request race condition.
    // -----------------------------------------------------------------------

    const { data: payment, error: paymentError } = await admin
      .from("payments")
      .insert({
        user_id: user.id,
        marketplace_order_id: order.id,
        amount,
        currency: "KES",
        payment_method: "mpesa",
        payment_status: "processing",
        processing_fee: 0,
        processing_fee_snapshot: {
          source: "marketplace_stk_push",
          daraja_application: MPESA_APP_NAME,
          shortcode: MPESA_SHORTCODE,
          environment: MPESA_ENVIRONMENT,
          transaction_type: MPESA_TRANSACTION_TYPE,
          note:
            "No active KES processing rate was configured at implementation time.",
        },
      })
      .select("id")
      .single();

    if (paymentError || !payment) {
      // Unique index violation means another request won the race.
      if (paymentError?.code === "23505") {
        const { data: activePayment } =
          await findExistingPayment(order.id);

        return jsonResponse(
          {
            success: false,
            error: "A payment attempt is already being processed.",
            payment_id: activePayment?.id ?? null,
          },
          409,
          origin,
        );
      }

      console.error(
        "Payment record creation failed:",
        paymentError?.message,
      );

      return jsonResponse(
        {
          success: false,
          error:
            "Unable to create payment attempt. Verify File 19 and payment database configuration.",
        },
        500,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 7. Submit STK Push
    // -----------------------------------------------------------------------

    const timestamp = getDarajaTimestamp();
    const password = generatePassword(timestamp);

    // M-Pesa AccountReference is limited to 12 characters.
    const accountReference = String(order.order_number || "MEIORDER")
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 12) || "MEIORDER";

    const stkPayload = {
      BusinessShortCode: MPESA_SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: MPESA_TRANSACTION_TYPE,
      Amount: amount,
      PartyA: phone,
      PartyB: MPESA_SHORTCODE,
      PhoneNumber: phone,
      CallBackURL: MPESA_CALLBACK_URL,
      AccountReference: accountReference,
      TransactionDesc: "MEI MARKET",
    };

    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      STK_TIMEOUT_MS,
    );

    let stkResponse: Response;
    let stkResult: Record<string, unknown>;

    try {
      stkResponse = await fetch(
        `${API_BASE}/mpesa/stkpush/v1/processrequest`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(stkPayload),
          signal: controller.signal,
        },
      );

      stkResult = await stkResponse.json().catch(() => ({}));
    } catch (error) {
      // The request may have reached Safaricom.
      // Do not mark the payment failed after an ambiguous timeout.
      console.error(
        "STK request outcome uncertain:",
        error instanceof Error ? error.name : "Unknown error",
      );

      return jsonResponse(
        {
          success: true,
          status: "processing",
          message:
            "The payment request may have reached Safaricom. Await confirmation; do not submit another payment yet.",
          payment_id: payment.id,
        },
        202,
        origin,
      );
    } finally {
      clearTimeout(timeout);
    }

    // -----------------------------------------------------------------------
    // 8. Interpret Safaricom response
    // -----------------------------------------------------------------------

    const responseCode = String(
      stkResult.ResponseCode ?? "",
    );

    const checkoutRequestId = String(
      stkResult.CheckoutRequestID ?? "",
    );

    const merchantRequestId = String(
      stkResult.MerchantRequestID ?? "",
    );

    if (
      !stkResponse.ok ||
      responseCode !== "0"
    ) {
      // Only mark failed for a definitive client-side rejection.
      // HTTP 5xx and malformed responses remain processing for reconciliation.
      const definitiveRejection =
        stkResponse.status >= 400 &&
        stkResponse.status < 500 &&
        responseCode !== "" &&
        !checkoutRequestId;

      if (definitiveRejection) {
        await markPaymentFailed(payment.id);

        return jsonResponse(
          {
            success: false,
            error:
              "Safaricom rejected the STK Push request. Check the payment details before trying again.",
            safaricom_response_code: responseCode,
          },
          502,
          origin,
        );
      }

      console.error("Safaricom response requires reconciliation:", {
        http_status: stkResponse.status,
        response_code: responseCode || null,
      });

      return jsonResponse(
        {
          success: true,
          status: "processing",
          message:
            "Safaricom's response is not conclusive. The payment will require confirmation before another attempt.",
          payment_id: payment.id,
        },
        202,
        origin,
      );
    }

    if (!checkoutRequestId) {
      console.error(
        "Accepted STK response missing CheckoutRequestID.",
      );

      return jsonResponse(
        {
          success: true,
          status: "processing",
          message:
            "Safaricom accepted the request but did not return its checkout reference. Reconciliation is required.",
          payment_id: payment.id,
        },
        202,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 9. Save Safaricom references for File 21 callback verification
    // -----------------------------------------------------------------------

    const { error: referenceError } = await admin
      .from("payments")
      .update({
        external_reference: checkoutRequestId,
        processing_fee_snapshot: {
          source: "marketplace_stk_push",
          daraja_application: MPESA_APP_NAME,
          shortcode: MPESA_SHORTCODE,
          environment: MPESA_ENVIRONMENT,
          transaction_type: MPESA_TRANSACTION_TYPE,
          checkout_request_id: checkoutRequestId,
          merchant_request_id: merchantRequestId,
          note:
            "No active KES processing rate was configured at implementation time.",
        },
      })
      .eq("id", payment.id)
      .eq("payment_status", "processing");

    if (referenceError) {
      // Never mark failed: Safaricom may already be processing the request.
      console.error(
        "Checkout reference could not be saved:",
        referenceError.message,
      );

      return jsonResponse(
        {
          success: true,
          status: "processing",
          message:
            "Safaricom accepted the request. Payment reference reconciliation is required.",
          payment_id: payment.id,
        },
        202,
        origin,
      );
    }

    // -----------------------------------------------------------------------
    // 10. Return initiation result
    // -----------------------------------------------------------------------

    return jsonResponse(
      {
        success: true,
        status: "processing",
        message:
          String(
            stkResult.CustomerMessage ||
              "STK Push sent. Enter your M-Pesa PIN on your phone.",
          ),
        payment_id: payment.id,
        order_id: order.id,
        checkout_request_id: checkoutRequestId,
      },
      202,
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
        error:
          "Payment service could not complete the request. Check payment status before retrying.",
      },
      500,
      origin,
    );
  }
});
