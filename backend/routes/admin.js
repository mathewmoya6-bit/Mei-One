
const express = require("express");
const { authenticate } = require("../middleware/auth");

const router = express.Router();

const ALLOWED_ROLES = [
  "SUPER_ADMIN",
  "ADMIN",
  "OPERATIONS",
  "FINANCE",
  "SUPPORT",
  "AUDITOR"
];

// Only these known dashboard sections can be queried.
// Never accept an arbitrary table name from a browser request.
const DATA_SECTIONS = {
  users: {
    table: "profiles",
    title: "Users"
  },
  services: {
    table: "services",
    title: "Services"
  },
  payments: {
    table: "payments",
    title: "Payments"
  },
  activity: {
    table: "activity_logs",
    title: "Activity"
  }
};

const PAGE_SIZE = 100;
const MAX_ACTIVITY = 100;

function sendError(res, status, message) {
  return res.status(status).json({
    success: false,
    message
  });
}

/**
 * Verify the signed-in user against the real admin_users record.
 *
 * The database fields used here are:
 * user_id, role, is_active.
 */
async function verifyAdministrator(req, res, next) {
  try {
    if (!req.user || !req.supabaseAdmin) {
      return sendError(
        res,
        401,
        "Authentication required."
      );
    }

    const { data: admin, error } = await req.supabaseAdmin
      .from("admin_users")
      .select("id, user_id, role, is_active, created_at")
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) {
      console.error(
        "MEI One administrator lookup failed:",
        error.message
      );

      return sendError(
        res,
        503,
        "Unable to verify administrator permissions."
      );
    }

    if (!admin || admin.is_active !== true) {
      return sendError(
        res,
        403,
        "Your MEI One administrator account is not active."
      );
    }

    const role = String(admin.role || "").toUpperCase();

    if (!ALLOWED_ROLES.includes(role)) {
      return sendError(
        res,
        403,
        "Your administrator role does not have access."
      );
    }

    req.admin = {
      ...admin,
      role
    };

    next();

  } catch (error) {
    console.error(
      "Administrator verification error:",
      error.message
    );

    return sendError(
      res,
      500,
      "Administrator verification failed."
    );
  }
}

const adminOnly = [
  authenticate,
  verifyAdministrator
];

/**
 * GET /api/admin/status
 *
 * Confirms that the authenticated administrator
 * can access the MEI One backend.
 */
router.get("/status", ...adminOnly, (req, res) => {
  return res.status(200).json({
    success: true,
    service: "MEI One Administration API",
    status: "ready",
    administrator: {
      user_id: req.admin.user_id,
      role: req.admin.role,
      active: req.admin.is_active
    }
  });
});

/**
 * GET /api/admin/me
 *
 * Returns the authenticated administrator profile.
 */
router.get("/me", ...adminOnly, (req, res) => {
  return res.status(200).json({
    success: true,
    administrator: {
      id: req.admin.id,
      user_id: req.admin.user_id,
      role: req.admin.role,
      is_active: req.admin.is_active,
      created_at: req.admin.created_at
    },
    user: {
      id: req.user.id,
      email: req.user.email
    }
  });
});

/**
 * Count records without returning their contents.
 */
async function countRows(client, table) {
  const { count, error } = await client
    .from(table)
    .select("*", {
      count: "exact",
      head: true
    });

  if (error) {
    console.error(
      `MEI One count failed for ${table}:`,
      error.message
    );

    return {
      count: null,
      error: true
    };
  }

  return {
    count: count ?? 0,
    error: false
  };
}

/**
 * GET /api/admin/stats
 *
 * Dashboard statistics matching the existing
 * MEI One admin dashboard.
 */
router.get("/stats", ...adminOnly, async (req, res) => {
  try {
    const client = req.supabaseAdmin;

    const sections = [
      ["users", "profiles"],
      ["services", "services"],
      ["payments", "payments"],
      ["activity", "activity_logs"]
    ];

    const results = await Promise.all(
      sections.map(async ([key, table]) => {
        return [
          key,
          await countRows(client, table)
        ];
      })
    );

    const stats = {};

    for (const [key, result] of results) {
      stats[key] = result.count;
    }

    return res.status(200).json({
      success: true,
      stats,
      partial: results.some(
        ([, result]) => result.error
      )
    });

  } catch (error) {
    console.error(
      "MEI One dashboard statistics error:",
      error.message
    );

    return sendError(
      res,
      500,
      "Unable to load dashboard statistics."
    );
  }
});

/**
 * GET /api/admin/activity
 *
 * Returns recent administrator/system activity.
 */
router.get("/activity", ...adminOnly, async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit || 10);

    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), MAX_ACTIVITY)
      : 10;

    const { data, error } = await req.supabaseAdmin
      .from("activity_logs")
      .select(
        "id, action, entity_type, description, created_at"
      )
      .order("created_at", {
        ascending: false
      })
      .limit(limit);

    if (error) {
      console.error(
        "MEI One activity lookup failed:",
        error.message
      );

      return sendError(
        res,
        503,
        "Unable to load recent activity."
      );
    }

    return res.status(200).json({
      success: true,
      count: data.length,
      activity: data
    });

  } catch (error) {
    console.error(
      "MEI One activity route error:",
      error.message
    );

    return sendError(
      res,
      500,
      "Unable to retrieve recent activity."
    );
  }
});

/**
 * GET /api/admin/data/:section
 *
 * Loads an approved dashboard data section.
 *
 * Supported sections:
 * users, services, payments, activity
 */
router.get("/data/:section", ...adminOnly, async (req, res) => {
  try {
    const section = String(
      req.params.section || ""
    ).toLowerCase();

    const config = DATA_SECTIONS[section];

    if (!config) {
      return sendError(
        res,
        400,
        "Unsupported administrator data section."
      );
    }

    const requestedLimit = Number(req.query.limit || PAGE_SIZE);

    const limit = Number.isInteger(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), PAGE_SIZE)
      : PAGE_SIZE;

    const offsetValue = Number(req.query.offset || 0);

    const offset = Number.isInteger(offsetValue)
      ? Math.max(offsetValue, 0)
      : 0;

    const { data, error, count } = await req.supabaseAdmin
      .from(config.table)
      .select("*", {
        count: "exact"
      })
      .order("created_at", {
        ascending: false
      })
      .range(offset, offset + limit - 1);

    if (error) {
      console.error(
        `MEI One ${section} data lookup failed:`,
        error.message
      );

      return sendError(
        res,
        503,
        `Unable to load ${config.title.toLowerCase()}.`
      );
    }

    return res.status(200).json({
      success: true,
      section,
      title: config.title,
      count: count ?? data.length,
      limit,
      offset,
      records: data
    });

  } catch (error) {
    console.error(
      "MEI One administrator data error:",
      error.message
    );

    return sendError(
      res,
      500,
      "Unable to retrieve administrator data."
    );
  }
});

module.exports = router;
