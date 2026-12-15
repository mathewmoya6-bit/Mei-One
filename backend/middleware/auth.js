
const { getAdminClient, getUserClient } = require("../config/supabase");

/**
 * Verify Supabase access token.
 * Attach authenticated user and Supabase clients to the request.
 */
async function authenticate(req, res, next) {
  try {
    const authorization = req.headers.authorization;

    if (!authorization || !authorization.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authentication required. Please sign in."
      });
    }

    const accessToken = authorization.slice(7).trim();

    if (!accessToken) {
      return res.status(401).json({
        success: false,
        message: "Access token is missing."
      });
    }

    const adminClient = getAdminClient();

    const {
      data: { user },
      error
    } = await adminClient.auth.getUser(accessToken);

    if (error || !user) {
      return res.status(401).json({
        success: false,
        message: "Your session is invalid or expired. Please sign in again."
      });
    }

    req.user = user;
    req.accessToken = accessToken;

    // User-scoped client preserves the caller's Supabase permissions and RLS.
    req.supabase = getUserClient(accessToken);

    // Privileged client is available only to trusted backend route handlers.
    req.supabaseAdmin = adminClient;

    next();
  } catch (error) {
    console.error("Authentication error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to verify your session."
    });
  }
}

/**
 * Restrict a route to specified administrator roles.
 *
 * Example:
 * router.get("/dashboard", authenticate, requireRole("SUPER_ADMIN", "ADMIN"), handler);
 */
function requireRole(...allowedRoles) {
  return async function (req, res, next) {
    try {
      if (!req.user) {
        return res.status(401).json({
          success: false,
          message: "Authentication required."
        });
      }

      const { data: admin, error } = await req.supabaseAdmin
        .from("admin_users")
        .select("id, user_id, role, status")
        .eq("user_id", req.user.id)
        .maybeSingle();

      if (error) {
        console.error("Admin role lookup failed:", error.message);

        return res.status(500).json({
          success: false,
          message: "Unable to verify administrator permissions."
        });
      }

      if (
        !admin ||
        String(admin.status || "").toLowerCase() !== "active"
      ) {
        return res.status(403).json({
          success: false,
          message: "Administrator access is not active."
        });
      }

      const role = String(admin.role || "").toUpperCase();

      if (!allowedRoles.map(r => r.toUpperCase()).includes(role)) {
        return res.status(403).json({
          success: false,
          message: "You do not have permission to perform this action."
        });
      }

      req.admin = admin;
      req.adminRole = role;

      next();
    } catch (error) {
      console.error("Role verification error:", error.message);

      return res.status(500).json({
        success: false,
        message: "Unable to verify administrator permissions."
      });
    }
  };
}

module.exports = {
  authenticate,
  requireRole
};
