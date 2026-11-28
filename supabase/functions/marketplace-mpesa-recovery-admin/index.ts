
import { createClient } from "npm:@supabase/supabase-js@2";

/**
 * MEI ONE MARKETPLACE
 * Secure administrator-triggered M-Pesa recovery
 *
 * File:
 * supabase/functions/marketplace-mpesa-recovery-admin/index.ts
 *
 * Purpose:
 * 1. Authenticate the administrator using Supabase Auth.
 * 2. Verify the administrator is active and has an approved role.
 * 3. Invoke the protected File 35 recovery worker server-to-server.
 *
 * This function does not:
 * - Initiate STK Push payments.
 * - Issue refunds.
 * - Mark payments as paid.
 * - Modify marketplace orders or payment records.
 */

const PROJECT_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const RECOVERY_WORKER_SECRET =
  Deno.env.get("RECOVERY_WORKER_SECRET") ?? "";

const ALLOWED_ROLES = new Set([
  "SUPER_ADMIN",
  "ADMIN",
  "FINANCE",
]);

const ALLOWED_ORIGINS = new Set([
  "https://mei-one.com",
  "https://www.mei-one.com",
  "https://mei-one.meipressgroup.com",
]);

const corsHeaders = (origin: string | null): HeadersInit => {
  const allowedOrigin =
    origin && ALLOWED_ORIGINS.has(origin)
      ? origin
      : "https://mei-one.com";

  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers":
      "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
};

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  origin: string | null,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(origin),
  });
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const origin = req.headers.get("Origin");

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(origin),
    });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, error: "METHOD_NOT_ALLOWED" },
      405,
      origin,
    );
  }

  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return jsonResponse(
      { success: false, error: "ORIGIN_NOT_ALLOWED" },
      403,
      origin,
    );
  }

  if (
    !PROJECT_URL ||
    !SERVICE_ROLE_KEY ||
    RECOVERY_WORKER_SECRET.length < 32
  ) {
    console.error("Recovery admin function configuration is incomplete.");

    return jsonResponse(
      { success: false, error: "SERVER_CONFIGURATION_ERROR" },
      500,
      origin,
    );
  }

  const token = getBearerToken(req);

  if (!token) {
    return jsonResponse(
      { success: false, error: "AUTHENTICATION_REQUIRED" },
      401,
      origin,
    );
  }

  try {
    const supabase = createClient(
      PROJECT_URL,
      SERVICE_ROLE_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      },
    );

    // Verify the supplied user access token.
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return jsonResponse(
        { success: false, error: "INVALID_AUTHENTICATION" },
        401,
        origin,
      );
    }

    // Verify active administrator status and role.
    const { data: admin, error: adminError } = await supabase
      .from("admin_users")
      .select("user_id, role, is_active")
      .eq("user_id", user.id)
      .eq("is_active", true)
      .maybeSingle();

    if (adminError) {
      console.error("Administrator verification failed:", adminError.message);

      return jsonResponse(
        { success: false, error: "ADMIN_VERIFICATION_FAILED" },
        500,
        origin,
      );
    }

    if (
      !admin ||
      admin.is_active !== true ||
      !ALLOWED_ROLES.has(String(admin.role ?? "").toUpperCase())
    ) {
      return jsonResponse(
        { success: false, error: "ADMIN_ACCESS_DENIED" },
        403,
        origin,
      );
    }

    // Invoke File 35 without exposing its secret to the browser.
    const workerUrl =
      `${PROJECT_URL}/functions/v1/marketplace-mpesa-recovery-worker`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);

    let workerResponse: Response;

    try {
      workerResponse = await fetch(workerUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${SERVICE_ROLE_KEY}`,
          "apikey": SERVICE_ROLE_KEY,
          "Content-Type": "application/json",
          "x-recovery-worker-secret": RECOVERY_WORKER_SECRET,
        },
        body: JSON.stringify({
          source: "administrator",
          requested_by: user.id,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    const workerText = await workerResponse.text();

    let workerData: unknown;

    try {
      workerData = workerText ? JSON.parse(workerText) : {};
    } catch {
      workerData = {
        message: "Recovery worker returned a non-JSON response.",
      };
    }

    if (!workerResponse.ok) {
      console.error(
        "Recovery worker returned HTTP status:",
        workerResponse.status,
      );

      return jsonResponse(
        {
          success: false,
          error: "RECOVERY_WORKER_FAILED",
          worker_status: workerResponse.status,
          message: "The recovery worker did not complete successfully.",
        },
        502,
        origin,
      );
    }

    return jsonResponse(
      {
        success: true,
        message: "Recovery worker completed its request.",
        requested_by: user.id,
        worker: workerData,
        safety: {
          stk_push_initiated: false,
          refund_initiated: false,
          payment_records_modified: false,
          order_records_modified: false,
        },
      },
      200,
      origin,
    );
  } catch (error) {
    const timedOut =
      error instanceof DOMException && error.name === "AbortError";

    console.error(
      "Recovery admin execution failed:",
      error instanceof Error ? error.message : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: timedOut
          ? "RECOVERY_WORKER_TIMEOUT"
          : "INTERNAL_SERVER_ERROR",
        message: timedOut
          ? "The recovery worker did not respond within 60 seconds."
          : "The recovery request could not be completed.",
      },
      timedOut ? 504 : 500,
      origin,
    );
  }
});
