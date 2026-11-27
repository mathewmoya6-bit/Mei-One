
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
// - Requires an active authorised administrator account.
// - Allows ADMIN, SUPER_ADMIN, FINANCE and AUDITOR roles.
// - Reads marketplace M-Pesa payment attempts.
// - Compares payments with their linked marketplace orders.
// - Identifies inconsistencies for manual investigation.
// - NEVER updates payment or order records.
// ============================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;

const ALLOWED_ROLES = [
  "ADMIN",
  "SUPER_ADMIN",
  "FINANCE",
  "AUDITOR",
];

interface PaymentRow {
  id: string;
  marketplace_order_id: string | null;
  user_id: string | null;
  amount: number | string;
  currency: string | null;
  payment_method: string | null;
  payment_status: string | null;
  transaction_reference: string | null;
  external_reference: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

interface OrderRow {
  id: string;
  order_number: string;
  customer_user_id: string;
  total_amount: number | string;
  currency: string;
  payment_status: string;
  order_status: string;
  created_at: string;
}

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
      "Vary": "Authorization",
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
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function amountsMatch(a: unknown, b: unknown): boolean {
  const left = safeNumber(a);
  const right = safeNumber(b);

  if (left === null || right === null) {
    return false;
  }

  return Math.round(left * 100) === Math.round(right * 100);
}

function configurationIsValid(): boolean {
  return Boolean(
    SUPABASE_URL &&
    SUPABASE_ANON_KEY &&
    SUPABASE_SERVICE_ROLE_KEY &&
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(SUPABASE_URL),
  );
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);

  return match?.[1]?.trim() || null;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "GET") {
    return jsonResponse(
      {
        success: false,
        error: "Method not allowed.",
      },
      405,
    );
  }

  if (!configurationIsValid()) {
    console.error("Marketplace audit API configuration is incomplete.");

    return jsonResponse(
      {
        success: false,
        error: "Audit service is not configured.",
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

  try {
    // -----------------------------------------------------------------------
    // 1. Authenticate the actual Supabase user.
    // -----------------------------------------------------------------------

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
            Authorization: `Bearer ${token}`,
          },
        },
      },
    );

    const {
      data: userData,
      error: userError,
    } = await userClient.auth.getUser(token);

    if (userError || !userData.user) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid or expired user session.",
        },
        401,
      );
    }

    const userId = userData.user.id;

    // -----------------------------------------------------------------------
    // 2. Verify active administrator access.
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

    const {
      data: adminRecord,
      error: adminError,
    } = await admin
      .from("admin_users")
      .select("user_id, role, is_active")
      .eq("user_id", userId)
      .eq("is_active", true)
      .maybeSingle();

    if (adminError) {
      console.error(
        "Administrator access lookup failed:",
        adminError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to verify administrator access.",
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
          error: "You are not authorised to access payment audits.",
        },
        403,
      );
    }

    // -----------------------------------------------------------------------
    // 3. Validate pagination.
    // -----------------------------------------------------------------------

    const url = new URL(req.url);
    const requestedLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(requestedLimit)))
      : DEFAULT_LIMIT;

    const requestedOffset = Number(url.searchParams.get("offset"));
    const offset = Number.isFinite(requestedOffset)
      ? Math.max(0, Math.min(10000, Math.floor(requestedOffset)))
      : 0;

    // -----------------------------------------------------------------------
    // 4. Retrieve marketplace M-Pesa payment attempts.
    // -----------------------------------------------------------------------

    const {
      data: paymentData,
      error: paymentError,
      count: totalPayments,
    } = await admin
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
          "transaction_reference",
          "external_reference",
          "paid_at",
          "created_at",
          "updated_at",
        ].join(","),
        { count: "exact" },
      )
      .eq("payment_method", "mpesa")
      .not("marketplace_order_id", "is", null)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (paymentError) {
      console.error(
        "Marketplace payment audit query failed:",
        paymentError.message,
      );

      return jsonResponse(
        {
          success: false,
          error: "Unable to retrieve marketplace payment records.",
        },
        500,
      );
    }

    const payments = (paymentData ?? []) as PaymentRow[];

    // -----------------------------------------------------------------------
    // 5. Retrieve matching orders.
    // -----------------------------------------------------------------------

    const orderIds = [
      ...new Set(
        payments
          .map((payment) => payment.marketplace_order_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];

    let orders: OrderRow[] = [];

    if (orderIds.length > 0) {
      const {
        data: orderData,
        error: orderError,
      } = await admin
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
          ].join(","),
        )
        .in("id", orderIds);

      if (orderError) {
        console.error(
          "Marketplace order audit query failed:",
          orderError.message,
        );

        return jsonResponse(
          {
            success: false,
            error: "Unable to retrieve linked marketplace orders.",
          },
          500,
        );
      }

      orders = (orderData ?? []) as OrderRow[];
    }

    const orderMap = new Map(
      orders.map((order) => [order.id, order]),
    );

    // -----------------------------------------------------------------------
    // 6. Audit each payment against its linked order.
    // -----------------------------------------------------------------------

    const results = payments.map((payment) => {
      const order = payment.marketplace_order_id
        ? orderMap.get(payment.marketplace_order_id)
        : undefined;

      const issues: string[] = [];

      if (!order) {
        issues.push("LINKED_ORDER_NOT_FOUND");
      } else {
        if (order.customer_user_id !== payment.user_id) {
          issues.push("CUSTOMER_OWNERSHIP_MISMATCH");
        }

        if (
          String(payment.currency ?? "").toUpperCase() !==
            String(order.currency ?? "").toUpperCase()
        ) {
          issues.push("CURRENCY_MISMATCH");
        }

        if (!amountsMatch(payment.amount, order.total_amount)) {
          issues.push("AMOUNT_MISMATCH");
        }

        if (
          payment.payment_status === "paid" &&
          order.payment_status !== "paid"
        ) {
          issues.push("PAYMENT_PAID_ORDER_NOT_PAID");
        }

        if (
          payment.payment_status !== "paid" &&
          order.payment_status === "paid"
        ) {
          issues.push("ORDER_PAID_PAYMENT_NOT_PAID");
        }

        if (
          payment.payment_status === "paid" &&
          order.order_status === "cancelled"
        ) {
          issues.push("PAID_ORDER_CANCELLED");
        }
      }

      if (
        payment.payment_status === "paid" &&
        !payment.transaction_reference
      ) {
        issues.push("PAID_PAYMENT_MISSING_RECEIPT_REFERENCE");
      }

      return {
        payment_id: payment.id,
        order_id: payment.marketplace_order_id,
        order_number: order?.order_number ?? null,
        amount: payment.amount,
        currency: payment.currency,
        payment_method: payment.payment_method,
        payment_status: payment.payment_status,
        order_payment_status: order?.payment_status ?? null,
        order_status: order?.order_status ?? null,
        transaction_reference: payment.transaction_reference,
        checkout_reference: payment.external_reference,
        created_at: payment.created_at,
        paid_at: payment.paid_at,
        audit_status: issues.length === 0 ? "clear" : "review_required",
        issues,
      };
    });

    // -----------------------------------------------------------------------
    // 7. Obtain exact payment status counts.
    // -----------------------------------------------------------------------

    const statuses = [
      "pending",
      "processing",
      "paid",
      "failed",
      "refunded",
      "cancelled",
    ];

    const summary: Record<string, number> = {};

    for (const status of statuses) {
      const {
        count,
        error,
      } = await admin
        .from("payments")
        .select("id", {
          count: "exact",
          head: true,
        })
        .eq("payment_method", "mpesa")
        .not("marketplace_order_id", "is", null)
        .eq("payment_status", status);

      if (error) {
        console.error(
          "Payment summary count failed:",
          status,
          error.message,
        );

        return jsonResponse(
          {
            success: false,
            error: "Unable to calculate payment audit summary.",
          },
          500,
        );
      }

      summary[status] = count ?? 0;
    }

    const reviewRequired = results.filter(
      (item) => item.audit_status === "review_required",
    ).length;

    // -----------------------------------------------------------------------
    // 8. Return read-only audit report.
    // -----------------------------------------------------------------------

    return jsonResponse({
      success: true,
      dashboard: "MEI One Marketplace M-Pesa Audit",
      mode: "read_only",
      administrator_role: adminRecord.role,
      summary: {
        total_marketplace_mpesa_payments: totalPayments ?? 0,
        ...summary,
        records_on_this_page: results.length,
        review_required_on_this_page: reviewRequired,
      },
      pagination: {
        limit,
        offset,
        total: totalPayments ?? 0,
        has_more: offset + results.length < (totalPayments ?? 0),
      },
      results,
      safeguards: {
        payment_records_modified: false,
        orders_modified: false,
        refunds_initiated: false,
        receipts_verified_by_this_endpoint: false,
      },
      generated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error(
      "Marketplace M-Pesa audit error:",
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
