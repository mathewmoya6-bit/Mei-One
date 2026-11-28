
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA RECOVERY WORKER
//
// MODE: AUDIT / VERIFICATION ONLY
//
// - Requires Supabase JWT verification at the gateway.
// - Requires an additional private worker secret.
// - Invokes the reconciliation function.
// - Does not update payment records.
// - Does not update marketplace orders.
// - Does not initiate or repeat customer payments.
// ============================================================================

const SUPABASE_URL =
  Deno.env.get("MEI_SUPABASE_URL") ??
  Deno.env.get("SUPABASE_URL") ??
  "";

const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("MEI_SUPABASE_SERVICE_ROLE_KEY") ??
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
  "";

const RECOVERY_WORKER_SECRET =
  Deno.env.get("RECOVERY_WORKER_SECRET") ?? "";

const RECONCILIATION_SECRET =
  Deno.env.get("RECONCILIATION_SECRET") ?? "";

const RECONCILIATION_FUNCTION =
  "marketplace-mpesa-reconcile";

const MAX_BATCH_SIZE = 50;
const DEFAULT_BATCH_SIZE = 20;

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

function isObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function constantTimeEqual(
  a: string,
  b: string,
): boolean {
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

// Reports configuration status only.
// Never returns or logs secret values.
function configurationDiagnostics() {
  return {
    supabase_url_present: SUPABASE_URL.length > 0,

    supabase_url_format_valid:
      /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(
        SUPABASE_URL,
      ),

    service_role_key_present:
      SUPABASE_SERVICE_ROLE_KEY.length > 0,

    recovery_worker_secret_present:
      RECOVERY_WORKER_SECRET.length > 0,

    recovery_worker_secret_length_valid:
      RECOVERY_WORKER_SECRET.length >= 32,

    reconciliation_secret_present:
      RECONCILIATION_SECRET.length > 0,

    reconciliation_secret_length_valid:
      RECONCILIATION_SECRET.length >= 32,
  };
}

function configurationIsValid(): boolean {
  const checks = configurationDiagnostics();

  return Object.values(checks).every(
    (value) => value === true,
  );
}

function isAuthorized(req: Request): boolean {
  const supplied =
    req.headers.get("x-recovery-worker-secret") ?? "";

  if (!supplied || !RECOVERY_WORKER_SECRET) {
    return false;
  }

  return constantTimeEqual(
    supplied,
    RECOVERY_WORKER_SECRET,
  );
}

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

  // Configuration diagnostics.
  if (!configurationIsValid()) {
    const checks = configurationDiagnostics();

    console.error(
      "Recovery worker configuration is incomplete.",
      JSON.stringify(checks),
    );

    return jsonResponse(
      {
        success: false,
        mode: "verification_only",
        error: "Recovery worker is not configured.",
        configuration_checks: checks,
        updated_records: 0,
        payment_updates_performed: false,
        order_updates_performed: false,
      },
      503,
    );
  }

  // Authenticate the calling recovery admin function.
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
    const rawBody = await req.text();

    if (
      new TextEncoder().encode(rawBody).length > 4096
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Request body is too large.",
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

    const requestedLimit = Number(body.limit);

    const limit = Number.isFinite(requestedLimit)
      ? Math.max(
          1,
          Math.min(
            MAX_BATCH_SIZE,
            Math.floor(requestedLimit),
          ),
        )
      : DEFAULT_BATCH_SIZE;

    const endpoint =
      `${SUPABASE_URL}/functions/v1/${RECONCILIATION_FUNCTION}`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization":
          `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        "x-reconciliation-secret":
          RECONCILIATION_SECRET,
      },
      body: JSON.stringify({ limit }),
      signal: AbortSignal.timeout(60000),
    });

    const result: unknown = await response.json().catch(
      () => null,
    );

    if (!response.ok || !isObject(result)) {
      console.error(
        "Reconciliation function returned an unsuccessful response.",
        response.status,
      );

      return jsonResponse(
        {
          success: false,
          mode: "verification_only",
          error:
            "Reconciliation service did not complete successfully.",
          reconciliation_http_status: response.status,
          updated_records: 0,
          payment_updates_performed: false,
          order_updates_performed: false,
        },
        502,
      );
    }

    if (result.success !== true) {
      return jsonResponse(
        {
          success: false,
          mode: "verification_only",
          error:
            "Reconciliation reported an unsuccessful result.",
          updated_records: 0,
          payment_updates_performed: false,
          order_updates_performed: false,
        },
        502,
      );
    }

    return jsonResponse({
      success: true,
      worker: "marketplace-mpesa-recovery-worker",
      mode: "verification_only",
      reconciliation: result,
      updated_records: 0,
      payment_updates_performed: false,
      order_updates_performed: false,
      checked_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      "Recovery worker execution failed.",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        mode: "verification_only",
        error: "Recovery worker execution failed.",
        updated_records: 0,
        payment_updates_performed: false,
        order_updates_performed: false,
      },
      500,
    );
  }
});
