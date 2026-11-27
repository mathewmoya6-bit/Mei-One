
/**
 * MEI ONE MARKETPLACE
 * FILE 33 — SECURE M-PESA STK CALLBACK
 *
 * Path:
 * supabase/functions/marketplace-mpesa-callback/index.ts
 *
 * PayBill: 4095377
 * Transaction type used by STK Push: CustomerPayBillOnline
 *
 * Dependencies:
 *   File 19 — marketplace_order_id relationship
 *   File 20 — marketplace-mpesa-stkpush
 *   File 32 — mei_finalize_marketplace_mpesa_payment RPC
 *
 * Security:
 *   - No browser authentication; Safaricom calls this endpoint.
 *   - Supabase service key is server-side only.
 *   - STK Query must confirm successful processing.
 *   - Callback must contain a genuine receipt and amount.
 *   - Finalization is delegated to the atomic database RPC.
 *
 * IMPORTANT:
 *   STK Query does not independently return the M-Pesa receipt.
 *   The receipt below is taken from the Safaricom callback.
 */

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";

const MPESA_CONSUMER_KEY =
  Deno.env.get("MPESA_CONSUMER_KEY") ?? "";

const MPESA_CONSUMER_SECRET =
  Deno.env.get("MPESA_CONSUMER_SECRET") ?? "";

const MPESA_PASSKEY =
  Deno.env.get("MPESA_PASSKEY") ?? "";

const MPESA_SHORTCODE =
  Deno.env.get("MPESA_SHORTCODE") ?? "";

const MPESA_ENVIRONMENT =
  (Deno.env.get("MPESA_ENVIRONMENT") ?? "").toLowerCase();

const EXPECTED_SHORTCODE = "4095377";

const DARaja_BASE_URL =
  MPESA_ENVIRONMENT === "production"
    ? "https://api.safaricom.co.ke"
    : MPESA_ENVIRONMENT === "sandbox"
      ? "https://sandbox.safaricom.co.ke"
      : "";

const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15000;

type JsonObject = Record<string, unknown>;

type CallbackMetadata = {
  Item?: Array<{
    Name?: string;
    Value?: unknown;
  }>;
};

type StkCallback = {
  MerchantRequestID?: string;
  CheckoutRequestID?: string;
  ResultCode?: number | string;
  ResultDesc?: string;
  CallbackMetadata?: CallbackMetadata;
};

function jsonResponse(
  body: JsonObject,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function getRequiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();

  if (!value) {
    throw new Error(`Missing server configuration: ${name}`);
  }

  return value;
}

/**
 * Supports the legacy Supabase service-role environment variable
 * and the newer secret-key dictionary.
 *
 * Never expose this value to browser code.
 */
function getSupabaseServiceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (legacy?.trim()) {
    return legacy.trim();
  }

  const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");

  if (secretKeysRaw) {
    try {
      const secretKeys = JSON.parse(secretKeysRaw);
      const defaultKey = secretKeys?.default;

      if (typeof defaultKey === "string" && defaultKey.trim()) {
        return defaultKey.trim();
      }
    } catch {
      throw new Error("Invalid SUPABASE_SECRET_KEYS configuration");
    }
  }

  throw new Error("Supabase server secret key is not configured");
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numericValue(value: unknown): number | null {
  if (
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    return null;
  }

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : null;
}

function getMetadataValue(
  metadata: CallbackMetadata | undefined,
  name: string,
): unknown {
  const items = metadata?.Item;

  if (!Array.isArray(items)) {
    return undefined;
  }

  const matches = items.filter(
    (item) => item?.Name === name,
  );

  // Reject duplicate fields instead of guessing.
  if (matches.length !== 1) {
    return undefined;
  }

  return matches[0].Value;
}

function isValidReceipt(receipt: string): boolean {
  return /^[A-Z0-9]{6,20}$/.test(receipt);
}

function isValidCheckoutId(value: string): boolean {
  return (
    value.length >= 5 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

function getDarajaTimestamp(): string {
  const now = new Date();

  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  const hours = String(now.getUTCHours()).padStart(2, "0");
  const minutes = String(now.getUTCMinutes()).padStart(2, "0");
  const seconds = String(now.getUTCSeconds()).padStart(2, "0");

  return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

function base64Encode(value: string): string {
  return btoa(value);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS,
  );

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function getDarajaAccessToken(): Promise<string> {
  const credentials = base64Encode(
    `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`,
  );

  const response = await fetchWithTimeout(
    `${DARaja_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: "GET",
      headers: {
        Authorization: `Basic ${credentials}`,
        Accept: "application/json",
      },
    },
  );

  if (!response.ok) {
    throw new Error(
      `Daraja OAuth failed with HTTP ${response.status}`,
    );
  }

  const data = await response.json();

  const token = cleanString(data?.access_token);

  if (!token) {
    throw new Error("Daraja OAuth returned no access token");
  }

  return token;
}

/**
 * Queries the exact STK CheckoutRequestID with Safaricom.
 *
 * A successful query confirms the STK request result.
 * It does not independently provide or verify the receipt.
 */
async function queryDarajaStk(
  checkoutRequestId: string,
): Promise<JsonObject> {
  const token = await getDarajaAccessToken();

  const timestamp = getDarajaTimestamp();

  const password = base64Encode(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`,
  );

  const response = await fetchWithTimeout(
    `${DARaja_BASE_URL}/mpesa/stkpushquery/v1/query`,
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

  const result = await response.json().catch(() => null);

  if (!response.ok || !result || typeof result !== "object") {
    throw new Error(
      `Daraja STK Query failed with HTTP ${response.status}`,
    );
  }

  return result as JsonObject;
}

function validateConfiguration(): void {
  getRequiredEnv("SUPABASE_URL");

  getSupabaseServiceKey();

  getRequiredEnv("MPESA_CONSUMER_KEY");
  getRequiredEnv("MPESA_CONSUMER_SECRET");
  getRequiredEnv("MPESA_PASSKEY");
  getRequiredEnv("MPESA_SHORTCODE");

  if (MPESA_SHORTCODE !== EXPECTED_SHORTCODE) {
    throw new Error("Unexpected M-Pesa PayBill shortcode");
  }

  if (
    MPESA_ENVIRONMENT !== "production" &&
    MPESA_ENVIRONMENT !== "sandbox"
  ) {
    throw new Error("Invalid MPESA_ENVIRONMENT");
  }
}

function createSupabaseAdmin() {
  return createClient(
    SUPABASE_URL,
    getSupabaseServiceKey(),
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: {
          "X-Application-Name": "MEI-One-Marketplace",
        },
      },
    },
  );
}

async function processSuccessfulCallback(
  callback: StkCallback,
): Promise<JsonObject> {
  const checkoutRequestId =
    cleanString(callback.CheckoutRequestID);

  const merchantRequestId =
    cleanString(callback.MerchantRequestID);

  if (!isValidCheckoutId(checkoutRequestId)) {
    throw new Error("Invalid CheckoutRequestID");
  }

  if (
    !merchantRequestId ||
    merchantRequestId.length > 128
  ) {
    throw new Error("Invalid MerchantRequestID");
  }

  const receiptValue = getMetadataValue(
    callback.CallbackMetadata,
    "MpesaReceiptNumber",
  );

  const amountValue = getMetadataValue(
    callback.CallbackMetadata,
    "Amount",
  );

  const receipt = cleanString(receiptValue).toUpperCase();
  const callbackAmount = numericValue(amountValue);

  if (!isValidReceipt(receipt)) {
    throw new Error("Missing or invalid M-Pesa receipt");
  }

  if (
    callbackAmount === null ||
    callbackAmount <= 0 ||
    !Number.isInteger(callbackAmount)
  ) {
    throw new Error("Missing or invalid callback amount");
  }

  const supabase = createSupabaseAdmin();

  // ----------------------------------------------------------
  // 1. Match callback to the exact stored payment attempt.
  // ----------------------------------------------------------

  const { data: payment, error: paymentError } = await supabase
    .from("payments")
    .select(`
      id,
      marketplace_order_id,
      user_id,
      amount,
      currency,
      payment_method,
      payment_status,
      transaction_reference,
      external_reference
    `)
    .eq("external_reference", checkoutRequestId)
    .eq("payment_method", "mpesa")
    .maybeSingle();

  if (paymentError) {
    throw new Error(
      `Payment lookup failed: ${paymentError.message}`,
    );
  }

  if (!payment) {
    // Safaricom may retry the callback. Do not acknowledge
    // an unknown checkout as successfully processed.
    throw new Error("No matching marketplace payment found");
  }

  if (!payment.marketplace_order_id) {
    throw new Error("Payment is not linked to a marketplace order");
  }

  if (payment.external_reference !== checkoutRequestId) {
    throw new Error("Stored checkout reference mismatch");
  }

  if (payment.payment_method !== "mpesa") {
    throw new Error("Payment method mismatch");
  }

  if (
    payment.currency?.toUpperCase() !== "KES" ||
    Number(payment.amount) !== callbackAmount
  ) {
    throw new Error("Callback amount or currency mismatch");
  }

  // ----------------------------------------------------------
  // 2. Query Safaricom for this exact checkout request.
  // ----------------------------------------------------------

  const stkResult = await queryDarajaStk(checkoutRequestId);

  if (
    cleanString(stkResult.CheckoutRequestID) !== checkoutRequestId
  ) {
    throw new Error("Safaricom checkout response mismatch");
  }

  if (String(stkResult.ResponseCode) !== "0") {
    throw new Error(
      "Safaricom did not accept the STK Query request",
    );
  }

  // Safaricom must report a completed successful STK request.
  // A missing ResultCode is not considered successful.
  if (String(stkResult.ResultCode) !== "0") {
    throw new Error(
      "Safaricom STK Query has not confirmed successful payment",
    );
  }

  // Compare MerchantRequestID if Safaricom returns it.
  // File 20 does not persist this field, so the callback's
  // MerchantRequestID cannot be checked against our database.
  const queriedMerchantRequestId =
    cleanString(stkResult.MerchantRequestID);

  if (
    queriedMerchantRequestId &&
    queriedMerchantRequestId !== merchantRequestId
  ) {
    throw new Error("MerchantRequestID mismatch");
  }

  // ----------------------------------------------------------
  // 3. Call the atomic File 32 finalization RPC.
  // ----------------------------------------------------------

  const { data: finalization, error: finalizationError } =
    await supabase.rpc(
      "mei_finalize_marketplace_mpesa_payment",
      {
        p_payment_id: payment.id,
        p_checkout_request_id: checkoutRequestId,
        p_receipt: receipt,
        p_verified_amount: callbackAmount,
        p_verified_currency: "KES",
      },
    );

  if (finalizationError) {
    throw new Error(
      `Atomic payment finalization failed: ${finalizationError.message}`,
    );
  }

  if (
    !finalization ||
    typeof finalization !== "object" ||
    finalization.success !== true
  ) {
    const code = cleanString(finalization?.code);

    // These are permanent business/security conflicts.
    // A repeated Safaricom callback cannot resolve them.
    const permanentCodes = new Set([
      "INVALID_PAYMENT_ID",
      "INVALID_CHECKOUT_REQUEST_ID",
      "INVALID_MPESA_RECEIPT",
      "INVALID_VERIFIED_AMOUNT",
      "UNSUPPORTED_CURRENCY",
      "PAYMENT_NOT_FOUND",
      "NOT_A_MARKETPLACE_PAYMENT",
      "INVALID_PAYMENT_METHOD",
      "CHECKOUT_REFERENCE_MISMATCH",
      "MARKETPLACE_ORDER_NOT_FOUND",
      "CUSTOMER_OWNERSHIP_MISMATCH",
      "CURRENCY_MISMATCH",
      "AMOUNT_MISMATCH",
      "ORDER_NOT_PAYABLE",
      "ORDER_ALREADY_REFUNDED",
      "PAYMENT_ALREADY_FINALIZED_DIFFERENT_RECEIPT",
      "ORDER_ALREADY_PAID_BY_ANOTHER_ATTEMPT",
      "PAYMENT_NOT_FINALIZABLE",
      "MPESA_RECEIPT_ALREADY_USED",
      "MPESA_RECEIPT_UNIQUENESS_CONFLICT",
    ]);

    if (permanentCodes.has(code)) {
      return {
        success: false,
        acknowledged: true,
        code: code || "PAYMENT_FINALIZATION_REJECTED",
        payment_id: payment.id,
        order_id: payment.marketplace_order_id,
      };
    }

    throw new Error(
      `Unexpected finalization result: ${code || "UNKNOWN"}`,
    );
  }

  const resultCode = cleanString(finalization.code);

  if (
    resultCode !== "PAYMENT_FINALIZED" &&
    resultCode !== "ALREADY_FINALIZED"
  ) {
    throw new Error("Unexpected payment finalization response");
  }

  return {
    success: true,
    acknowledged: true,
    code: resultCode,
    payment_id: payment.id,
    order_id: payment.marketplace_order_id,
    receipt,
    amount: callbackAmount,
    currency: "KES",
  };
}

// ------------------------------------------------------------
// HTTP ENTRY POINT
// ------------------------------------------------------------

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method !== "POST") {
    return jsonResponse(
      {
        success: false,
        error: "METHOD_NOT_ALLOWED",
      },
      405,
    );
  }

  const contentLength = Number(
    request.headers.get("content-length") ?? "0",
  );

  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_BODY_BYTES
  ) {
    return jsonResponse(
      {
        success: false,
        error: "REQUEST_TOO_LARGE",
      },
      413,
    );
  }

  try {
    validateConfiguration();

    const rawBody = await request.text();

    if (
      new TextEncoder().encode(rawBody).byteLength >
      MAX_BODY_BYTES
    ) {
      return jsonResponse(
        {
          success: false,
          error: "REQUEST_TOO_LARGE",
        },
        413,
      );
    }

    let payload: JsonObject;

    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse(
        {
          success: false,
          error: "INVALID_JSON",
        },
        400,
      );
    }

    const body = payload?.Body as JsonObject | undefined;

    const callback = body?.stkCallback as
      | StkCallback
      | undefined;

    if (!callback || typeof callback !== "object") {
      return jsonResponse(
        {
          success: false,
          error: "INVALID_STK_CALLBACK",
        },
        400,
      );
    }

    const checkoutRequestId =
      cleanString(callback.CheckoutRequestID);

    if (!isValidCheckoutId(checkoutRequestId)) {
      return jsonResponse(
        {
          success: false,
          error: "INVALID_CHECKOUT_REQUEST_ID",
        },
        400,
      );
    }

    const resultCode = numericValue(callback.ResultCode);

    if (resultCode === null) {
      return jsonResponse(
        {
          success: false,
          error: "INVALID_RESULT_CODE",
        },
        400,
      );
    }

    // --------------------------------------------------------
    // Non-success callback.
    //
    // Do not mark an order paid.
    // Do not automatically change the order to failed here.
    // The status and reconciliation workflow handles this.
    // --------------------------------------------------------

    if (resultCode !== 0) {
      return jsonResponse({
        success: true,
        acknowledged: true,
        code: "NON_SUCCESS_STK_CALLBACK",
        checkout_request_id: checkoutRequestId,
      });
    }

    // --------------------------------------------------------
    // Successful callback.
    // --------------------------------------------------------

    try {
      const result = await processSuccessfulCallback(callback);

      return jsonResponse(result, 200);
    } catch (error) {
      // Do not log access tokens, passkeys, customer phone
      // numbers, or the full callback payload.
      console.error(
        "MEI marketplace callback processing error:",
        error instanceof Error ? error.message : "Unknown error",
      );

      // A temporary failure should permit callback retry.
      return jsonResponse(
        {
          success: false,
          acknowledged: false,
          error: "PAYMENT_VERIFICATION_PENDING",
          checkout_request_id: checkoutRequestId,
        },
        503,
      );
    }
  } catch (error) {
    console.error(
      "MEI marketplace callback configuration error:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: "CALLBACK_CONFIGURATION_ERROR",
      },
      500,
    );
  }
});
