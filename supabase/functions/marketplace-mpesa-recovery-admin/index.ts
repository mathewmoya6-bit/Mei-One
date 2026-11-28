
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA RECOVERY ADMIN
//
// File:
// supabase/functions/marketplace-mpesa-recovery-admin/index.ts
//
// PURPOSE:
// Secure administrator entry point for manual M-Pesa verification.
//
// SECURITY:
// - Supabase JWT verification is enabled in config.toml.
// - Validates the authenticated user with Supabase Auth.
// - Requires an active admin_users record.
// - Allows only SUPER_ADMIN, ADMIN and FINANCE roles.
// - Requires explicit confirmation.
// - Calls the protected recovery worker using server-side secrets.
//
// SAFETY:
// - Verification only.
// - No payment updates.
// - No order updates.
// - No refunds.
// - No new STK Push requests.
// ============================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const RECOVERY_WORKER_SECRET =
  Deno.env.get("RECOVERY_WORKER_SECRET") ?? "";

const RECOVERY_WORKER_FUNCTION =
  "marketplace-mpesa-recovery-worker";

const MAX_BATCH_SIZE = 50;
const DEFAULT_BATCH_SIZE = 20;
const MAX_BODY_BYTES = 4096;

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

const corsHeaders = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(
  body: unknown,
  status = 200,
  origin?: string | null,
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...corsHeaders,
  });

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }

  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
}

function isObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);

  return match?.[1]?.trim() || null;
}

function configurationIsValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_SERVICE_ROLE_KEY &&
    RECOVERY_WORKER_SECRET.length >= 32 &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(
      SUPABASE_URL,
    ),
  );
}

function parseBatchLimit(value: unknown): number {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return DEFAULT_BATCH_SIZE;
  }

  const parsed = Number(value);

  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_BATCH_SIZE
  ) {
    throw new Error(
      `Batch limit must be an integer between 1 and ${MAX_BATCH_SIZE}.`,
    );
  }

  return parsed;
}

function getRequestId(): string {
  return crypto.randomUUID();
}

async function authenticateAdministrator(
  token: string,
) {
  const supabase = createClient(
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    },
  );

  const {
    data: authData,
    error: authError,
  } = await supabase.auth.getUser(token);

  if (authError || !authData.user) {
    return {
      authorized: false,
      reason: "Invalid or expired access token.",
    };
  }

  const userId = authData.user.id;

  const {
    data: adminRecord,
    error: adminError,
  } = await supabase
    .from("admin_users")
    .select("user_id, role, is_active")
    .eq("user_id", userId)
    .maybeSingle();

  if (adminError) {
    console.error(
      "Administrator lookup failed:",
      adminError.message,
    );

    return {
      authorized: false,
      reason: "Administrator authorization could not be verified.",
    };
  }

  if (!adminRecord || adminRecord.is_active !== true) {
    return {
      authorized: false,
      reason: "An active administrator account is required.",
    };
  }

  const role = String(adminRecord.role ?? "")
    .trim()
    .toUpperCase();

  if (!ALLOWED_ROLES.has(role)) {
    return {
      authorized: false,
      reason: "Your administrator role cannot run recovery verification.",
    };
  }

  return {
    authorized: true,
    userId,
    role,
  };
}

async function invokeRecoveryWorker(
  limit: number,
): Promise<{
  ok: boolean;
  status: number;
  result: unknown;
}> {
  const endpoint =
    `${SUPABASE_URL}/functions/v1/${RECOVERY_WORKER_FUNCTION}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Authorization":
        `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      "x-recovery-worker-secret":
        RECOVERY_WORKER_SECRET,
    },
    body: JSON.stringify({ limit }),
    signal: AbortSignal.timeout(65000),
  });

  const responseText = await response.text();

  if (responseText.length > 1_000_000) {
    return {
      ok: false,
      status: response.status,
      result: {
        error: "Recovery worker response exceeded the permitted size.",
      },
    };
  }

  let result: unknown = null;

  try {
    result = responseText
      ? JSON.parse(responseText)
      : null;
  } catch {
    result = null;
  }

  return {
    ok: response.ok && isObject(result) &&
      result.success === true,
    status: response.status,
    result,
  };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  const requestId = getRequestId();

  // --------------------------------------------------------------------------
  // CORS
  // --------------------------------------------------------------------------

  if (req.method === "OPTIONS") {
    if (
      origin &&
      !ALLOWED_ORIGINS.has(origin)
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Origin not allowed.",
          request_id: requestId,
        },
        403,
      );
    }

    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders,
        ...(origin
          ? {
              "Access-Control-Allow-Origin": origin,
              "Vary": "Origin",
            }
          : {}),
      },
    });
  }

  if (
    origin &&
    !ALLOWED_ORIGINS.has(origin)
  ) {
    return jsonResponse(
      {
        success: false,
        error: "Origin not allowed.",
        request_id: requestId,
      },
      403,
    );
  }

  // --------------------------------------------------------------------------
  // METHOD
  // --------------------------------------------------------------------------

  if (req.method !== "POST") {
    return jsonResponse(
      {
        success: false,
        error: "Method not allowed.",
        request_id: requestId,
      },
      405,
      origin,
    );
  }

  // --------------------------------------------------------------------------
  // CONFIGURATION
  // --------------------------------------------------------------------------

  if (!configurationIsValid()) {
    console.error(
      "Recovery admin configuration is incomplete.",
      requestId,
    );

    return jsonResponse(
      {
        success: false,
        error: "Recovery administration is not configured.",
        request_id: requestId,
      },
      503,
      origin,
    );
  }

  // --------------------------------------------------------------------------
  // AUTHENTICATION
  // --------------------------------------------------------------------------

  const token = getBearerToken(req);

  if (!token) {
    return jsonResponse(
      {
        success: false,
        error: "A valid administrator access token is required.",
        request_id: requestId,
      },
      401,
      origin,
    );
  }

  try {
    const administrator =
      await authenticateAdministrator(token);

    if (!administrator.authorized) {
      return jsonResponse(
        {
          success: false,
          error: administrator.reason,
          request_id: requestId,
        },
        403,
        origin,
      );
    }

    // ------------------------------------------------------------------------
    // REQUEST VALIDATION
    // ------------------------------------------------------------------------

    const rawBody = await req.text();

    if (
      new TextEncoder().encode(rawBody).length >
      MAX_BODY_BYTES
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Request body is too large.",
          request_id: requestId,
        },
        413,
        origin,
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
            request_id: requestId,
          },
          400,
          origin,
        );
      }

      if (!isObject(parsed)) {
        return jsonResponse(
          {
            success: false,
            error: "Request body must be a JSON object.",
            request_id: requestId,
          },
          400,
          origin,
        );
      }

      body = parsed;
    }

    if (body.confirm !== true) {
      return jsonResponse(
        {
          success: false,
          error: "Explicit confirmation is required.",
          required_confirmation: {
            confirm: true,
          },
          request_id: requestId,
        },
        400,
        origin,
      );
    }

    let limit: number;

    try {
      limit = parseBatchLimit(body.limit);
    } catch (error) {
      return jsonResponse(
        {
          success: false,
          error: error instanceof Error
            ? error.message
            : "Invalid batch limit.",
          request_id: requestId,
        },
        400,
        origin,
      );
    }

    // ------------------------------------------------------------------------
    // INVOKE PROTECTED WORKER
    // ------------------------------------------------------------------------

    console.info(
      "Administrator started M-Pesa verification.",
      {
        request_id: requestId,
        administrator_id: administrator.userId,
        role: administrator.role,
        batch_limit: limit,
      },
    );

    const worker = await invokeRecoveryWorker(limit);

    if (!worker.ok) {
      console.error(
        "Recovery worker returned an unsuccessful response.",
        {
          request_id: requestId,
          worker_status: worker.status,
        },
      );

      return jsonResponse(
        {
          success: false,
          mode: "verification_only",
          error: "The recovery worker did not complete successfully.",
          worker_http_status: worker.status,
          updated_records: 0,
          request_id: requestId,
        },
        502,
        origin,
      );
    }

    // ------------------------------------------------------------------------
    // SUCCESS
    // ------------------------------------------------------------------------

    return jsonResponse(
      {
        success: true,
        function: "marketplace-mpesa-recovery-admin",
        mode: "verification_only",
        message:
          "M-Pesa verification completed. No payment or order records were modified.",
        administrator: {
          user_id: administrator.userId,
          role: administrator.role,
        },
        batch_limit: limit,
        worker_result: worker.result,
        updated_records: 0,
        payment_updates_performed: false,
        order_updates_performed: false,
        refunds_performed: false,
        stk_push_requests_created: 0,
        completed_at: new Date().toISOString(),
        request_id: requestId,
      },
      200,
      origin,
    );
  } catch (error) {
    console.error(
      "Recovery admin execution failed.",
      {
        request_id: requestId,
        message: error instanceof Error
          ? error.message
          : "Unknown error",
      },
    );

    return jsonResponse(
      {
        success: false,
        mode: "verification_only",
        error: "Recovery administration failed.",
        updated_records: 0,
        request_id: requestId,
      },
      500,
      origin,
    );
  }
});
