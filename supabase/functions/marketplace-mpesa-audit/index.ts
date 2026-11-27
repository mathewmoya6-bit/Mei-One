
import { createClient } from "npm:@supabase/supabase-js@2";

// ============================================================================
// MEI ONE MARKETPLACE — M-PESA PAYMENT AUDIT API
//
// File:
// supabase/functions/marketplace-mpesa-audit/index.ts
//
// MODE: READ ONLY
//
// - Requires a valid Supabase user JWT.
// - Requires an active authorized administrator.
// - Reads marketplace M-Pesa payment records.
// - Detects payment/order inconsistencies.
// - Supports pagination.
// - Never modifies payments, orders, balances or receipts.
// ============================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const AUDIT_WINDOW_DAYS = 90;

const ALLOWED_ROLES = [
  "SUPER_ADMIN",
  "ADMIN",
  "FINANCE",
  "AUDITOR",
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MarketplaceOrder {
  id: string;
  order_number: string;
  customer_user_id: string;
  total_amount: number | string;
  currency: string;
  payment_status: string;
  order_status: string;
}

interface PaymentRow {
  id: string;
  user_id: string | null;
  marketplace_order_id: string | null;
  amount: number | string;
  currency: string;
  payment_method: string | null;
  payment_status: string;
  transaction_reference: string | null;
  external_reference: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  marketplace_orders: MarketplaceOrder | null;
}

interface AuditFinding {
  code: string;
  severity: "critical" | "warning" | "info";
  description: string;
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
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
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

  return Math.round(left * 100) ===
    Math.round(right * 100);
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);

  return match?.[1]?.trim() || null;
}

function getFindings(
  payment: PaymentRow,
  order: MarketplaceOrder | null,
): AuditFinding[] {
  const findings: AuditFinding[] = [];

  if (!order) {
    findings.push({
      code: "ORDER_NOT_FOUND",
      severity: "critical",
      description:
        "The linked marketplace order could not be retrieved.",
    });

    return findings;
  }

  if (payment.user_id !== order.customer_user_id) {
    findings.push({
      code: "CUSTOMER_OWNERSHIP_MISMATCH",
      severity: "critical",
      description:
        "The payment customer does not match the order customer.",
    });
  }

  if (
    String(payment.currency ?? "").toUpperCase() !==
      String(order.currency ?? "").toUpperCase()
  ) {
    findings.push({
      code: "CURRENCY_MISMATCH",
      severity: "critical",
      description:
        "The payment and marketplace order currencies differ.",
    });
  }

  if (!amountsMatch(payment.amount, order.total_amount)) {
    findings.push({
      code: "AMOUNT_MISMATCH",
      severity: "critical",
      description:
        "The payment amount does not match the order total.",
    });
  }

  const paymentStatus =
    String(payment.payment_status ?? "").toLowerCase();

  const orderPaymentStatus =
    String(order.payment_status ?? "").toLowerCase();

  const orderStatus =
    String(order.order_status ?? "").toLowerCase();

  if (
    paymentStatus === "paid" &&
    orderPaymentStatus !== "paid"
  ) {
    findings.push({
      code: "PAYMENT_PAID_ORDER_UNPAID",
      severity: "critical",
      description:
        "The payment is marked paid but the order is not marked paid.",
    });
  }

  if (
    paymentStatus !== "paid" &&
    orderPaymentStatus === "paid"
  ) {
    findings.push({
      code: "ORDER_PAID_PAYMENT_UNPAID",
      severity: "critical",
      description:
        "The order is marked paid but this payment attempt is not paid.",
    });
  }

  if (
    paymentStatus === "paid" &&
    ["cancelled", "canceled"].includes(orderStatus)
  ) {
    findings.push({
      code: "PAID_CANCELLED_ORDER",
      severity: "critical",
      description:
        "A paid payment is linked to a cancelled order.",
    });
  }

  if (
    paymentStatus === "processing" &&
    Date.now() - new Date(payment.created_at).getTime() >
      15 * 60 * 1000
  ) {
    findings.push({
      code: "STALE_PROCESSING_PAYMENT",
      severity: "warning",
      description:
        "The M-Pesa payment has remained processing for more than 15 minutes.",
    });
  }

  if (
    paymentStatus === "processing" &&
    !payment.external_reference
  ) {
    findings.push({
      code: "MISSING_CHECKOUT_REFERENCE",
      severity: "critical",
      description:
        "The processing payment has no Daraja checkout reference.",
    });
  }

  if (
    paymentStatus === "paid" &&
    !payment.transaction_reference
  ) {
    findings.push({
      code: "MISSING_MPESA_RECEIPT",
      severity: "critical",
      description:
        "The payment is marked paid but has no M-Pesa receipt reference.",
    });
  }

  if (findings.length === 0) {
    findings.push({
      code: "NO_DETECTED_MISMATCH",
      severity: "info",
      description:
        "No configured payment/order consistency issue was detected.",
    });
  }

  return findings;
}

function configurationIsValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_SERVICE_ROLE_KEY &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(
      SUPABASE_URL,
    ),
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
    console.error("Payment audit configuration is incomplete.");

    return jsonResponse(
      {
        success: false,
        error: "Payment audit service is not configured.",
      },
      503,
    );
  }

  const token = getBearerToken(req);

  if (!token) {
    return jsonResponse(
      {
        success: false,
        error: "Authentication required.",
      },
      401,
    );
  }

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
    // 1. Verify the Supabase user JWT
    // -----------------------------------------------------------------------

    const {
      data: authData,
      error: authError,
    } = await admin.auth.getUser(token);

    if (authError || !authData.user) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid or expired authentication token.",
        },
        401,
      );
    }

    const userId = authData.user.id;

    // -----------------------------------------------------------------------
    // 2. Verify active administrator and permitted role
    // -----------------------------------------------------------------------

    const {
      data: adminRecord,
      error: adminError,
    } = await admin
      .from("admin_users")
      .select("id,user_id,role,is_active")
      .eq("user_id", userId)
      .eq("is_active", true)
      .maybeSingle();

    if (adminError) {
      console.error(
        "Administrator authorization lookup failed:",
        adminError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to verify administrator permissions.",
        },
        500,
      );
    }

    if (
      !adminRecord ||
      !ALLOWED_ROLES.includes(
        String(adminRecord.role ?? "").toUpperCase(),
      )
    ) {
      return jsonResponse(
        {
          success: false,
          error: "You are not authorized to access payment audits.",
        },
        403,
      );
    }

    // -----------------------------------------------------------------------
    // 3. Validate pagination request
    // -----------------------------------------------------------------------

    const rawBody = await req.text();

    if (new TextEncoder().encode(rawBody).length > 4096) {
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

    const requestedLimit = safeNumber(body.limit);
    const requestedOffset = safeNumber(body.offset);

    const limit = Math.max(
      1,
      Math.min(
        MAX_PAGE_SIZE,
        Math.floor(requestedLimit ?? DEFAULT_PAGE_SIZE),
      ),
    );

    const offset = Math.max(
      0,
      Math.min(
        100000,
        Math.floor(requestedOffset ?? 0),
      ),
    );

    // -----------------------------------------------------------------------
    // 4. Retrieve recent marketplace M-Pesa payments
    // -----------------------------------------------------------------------

    const since = new Date(
      Date.now() -
        AUDIT_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString();

    const {
      data,
      error: paymentError,
      count,
    } = await admin
      .from("payments")
      .select(
        `
          id,
          user_id,
          marketplace_order_id,
          amount,
          currency,
          payment_method,
          payment_status,
          transaction_reference,
          external_reference,
          paid_at,
          created_at,
          updated_at,
          marketplace_orders!payments_marketplace_order_id_fkey (
            id,
            order_number,
            customer_user_id,
            total_amount,
            currency,
            payment_status,
            order_status
          )
        `,
        { count: "exact" },
      )
      .eq("payment_method", "mpesa")
      .not("marketplace_order_id", "is", null)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (paymentError) {
      console.error(
        "Payment audit query failed:",
        paymentError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve payment audit records.",
        },
        500,
      );
    }

    const payments = (data ?? []) as unknown as PaymentRow[];

    // -----------------------------------------------------------------------
    // 5. Analyze records without modifying the database
    // -----------------------------------------------------------------------

    const audited = payments.map((payment) => {
      const order = payment.marketplace_orders ?? null;
      const findings = getFindings(payment, order);

      return {
        payment_id: payment.id,
        order_id: payment.marketplace_order_id,
        order_number: order?.order_number ?? null,
        amount: safeNumber(payment.amount),
        currency: payment.currency,
        payment_status: payment.payment_status,
        order_payment_status: order?.payment_status ?? null,
        order_status: order?.order_status ?? null,
        transaction_reference:
          payment.transaction_reference,
        external_reference:
          payment.external_reference,
        paid_at: payment.paid_at,
        created_at: payment.created_at,
        updated_at: payment.updated_at,
        findings,
        has_critical_finding: findings.some(
          (item) => item.severity === "critical",
        ),
        requires_review: findings.some(
          (item) => item.severity !== "info",
        ),
      };
    });

    // -----------------------------------------------------------------------
    // 6. Build page-level audit summary
    // -----------------------------------------------------------------------

    const summary = {
      records_on_page: audited.length,
      total_matching_records: count ?? 0,
      processing: 0,
      paid: 0,
      failed: 0,
      cancelled: 0,
      critical_findings: 0,
      warning_findings: 0,
      records_requiring_review: 0,
    };

    for (const record of audited) {
      const status =
        String(record.payment_status ?? "").toLowerCase();

      if (status === "processing") summary.processing++;
      if (status === "paid") summary.paid++;
      if (status === "failed") summary.failed++;
      if (status === "cancelled") summary.cancelled++;

      if (record.requires_review) {
        summary.records_requiring_review++;
      }

      for (const finding of record.findings) {
        if (finding.severity === "critical") {
          summary.critical_findings++;
        }

        if (finding.severity === "warning") {
          summary.warning_findings++;
        }
      }
    }

    // -----------------------------------------------------------------------
    // 7. Return audit results
    // -----------------------------------------------------------------------

    return jsonResponse({
      success: true,
      audit: {
        mode: "read_only",
        source: "marketplace_mpesapayments",
        period_days: AUDIT_WINDOW_DAYS,
        since,
        generated_at: new Date().toISOString(),
        generated_by: userId,
        administrator_role: adminRecord.role,
      },
      pagination: {
        limit,
        offset,
        total: count ?? 0,
        has_more:
          offset + audited.length < (count ?? 0),
      },
      summary,
      records: audited,
      safety: {
        database_writes: false,
        payments_modified: false,
        orders_modified: false,
        refunds_initiated: false,
        mpesa_requests_initiated: false,
      },
    });
  } catch (error) {
    console.error(
      "Marketplace payment audit failed:",
      error instanceof Error
        ? error.message
        : "Unknown error",
    );

    return jsonResponse(
      {
        success: false,
        error: "Marketplace payment audit failed.",
      },
      500,
    );
  }
});
