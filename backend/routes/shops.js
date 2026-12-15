
const express = require("express");

const { authenticate } = require("../middleware/auth");

const router = express.Router();

const SHOP_STK_FUNCTION = "shop-registration-mpesa-stkpush";

function isValidUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || "").trim()
  );
}

function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || "").trim();
  const anonKey = String(process.env.SUPABASE_ANON_KEY || "").trim();

  if (!url || !anonKey) {
    throw new Error("Supabase configuration is incomplete.");
  }

  return {
    url: url.replace(/\/+$/, ""),
    anonKey
  };
}

// Initiate the existing shop setup STK workflow.
// The authenticated administrator must provide the shop ID.
// Amount and owner phone are determined by the existing
// Supabase Edge Function, never supplied by the browser.

router.post("/setup-payment", authenticate, async (req, res) => {
  try {
    const shopId = String(req.body?.shop_id || "").trim();

    if (!isValidUuid(shopId)) {
      return res.status(400).json({
        success: false,
        message: "A valid shop_id is required."
      });
    }

    // Match the existing Supabase Edge Function's admin check.
    const { data: isAdmin, error: adminError } =
      await req.supabase.rpc("is_admin");

    if (adminError) {
      console.error(
        "Shop administrator verification failed:",
        adminError.message
      );

      return res.status(503).json({
        success: false,
        message: "Unable to verify administrator permissions."
      });
    }

    if (isAdmin !== true) {
      return res.status(403).json({
        success: false,
        message: "Administrator access is required."
      });
    }

    const { url, anonKey } = getSupabaseConfig();

    const endpoint =
      `${url}/functions/v1/${SHOP_STK_FUNCTION}`;

    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, 30000);

    let upstream;

    try {
      upstream = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${req.accessToken}`,
          "apikey": anonKey,
          "Accept": "application/json"
        },
        body: JSON.stringify({
          shop_id: shopId
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }

    const responseText = await upstream.text();

    let result;

    try {
      result = JSON.parse(responseText);
    } catch {
      result = {
        success: false,
        message: "The shop payment service returned an invalid response."
      };
    }

    if (!upstream.ok) {
      return res.status(upstream.status).json({
        success: false,
        message:
          result.error ||
          result.message ||
          "Unable to initiate shop setup payment.",
        details: result.details || undefined,
        payment_status: result.payment_status || undefined
      });
    }

    return res.status(200).json({
      success: true,
      message:
        result.message ||
        "Shop setup payment request processed.",
      amount: result.amount,
      currency: result.currency || "KES",
      phone: result.phone,
      reference: result.reference,
      payment_status: result.payment_status
    });

  } catch (error) {
    console.error("Shop setup payment route failed:", error.message);

    return res.status(
      error.name === "AbortError" ? 504 : 500
    ).json({
      success: false,
      message: error.name === "AbortError"
        ? "Shop payment service timed out. Check the existing payment attempt before retrying."
        : "Unable to process shop setup payment."
    });
  }
});

// Update the separate M-Pesa destination for a shop.
// The general shop contact phone is deliberately left unchanged.
router.patch("/mpesa-number", authenticate, async (req, res) => {
  try {
    const shopId = String(req.body?.shop_id || "").trim();
    const rawPhone = String(req.body?.mpesa_phone || "").trim();
    const digits = rawPhone.replace(/\\D/g, "");
    let normalized = digits;
    if (normalized.startsWith("0")) normalized = "254" + normalized.slice(1);
    else if (normalized.startsWith("7") || normalized.startsWith("1")) normalized = "254" + normalized;

    if (!isValidUuid(shopId)) {
      return res.status(400).json({ success: false, message: "A valid shop_id is required." });
    }
    if (!/^254[17]\\d{8}$/.test(normalized)) {
      return res.status(400).json({ success: false, message: "Enter a valid Kenyan M-Pesa number, for example 0712345678 or 254712345678." });
    }

    const { data: isAdmin, error: adminError } = await req.supabase.rpc("is_admin");
    if (adminError || isAdmin !== true) {
      return res.status(adminError ? 503 : 403).json({
        success: false,
        message: adminError ? "Unable to verify administrator permissions." : "Administrator access is required."
      });
    }

    const { data: shop, error } = await req.supabaseAdmin
      .from("marketplace_shops")
      .update({ mpesa_phone: normalized, updated_at: new Date().toISOString() })
      .eq("id", shopId)
      .select("id,shop_name,phone,mpesa_phone")
      .maybeSingle();

    if (error) {
      console.error("Shop M-Pesa number update failed:", error.message);
      return res.status(500).json({ success: false, message: "Could not save the M-Pesa number." });
    }
    if (!shop) return res.status(404).json({ success: false, message: "Shop not found." });

    return res.json({
      success: true,
      message: "Separate M-Pesa number saved. The shop contact number was not changed.",
      mpesa_phone: shop.mpesa_phone
    });
  } catch (error) {
    console.error("Shop M-Pesa number route failed:", error.message);
    return res.status(500).json({ success: false, message: "Unable to update the M-Pesa number." });
  }
});

// Basic route health check.

router.get("/status", (req, res) => {
  return res.status(200).json({
    success: true,
    service: "MEI One shop registration",
    status: "ready",
    paymentWorkflow: "Supabase shop registration STK"
  });
});

module.exports = router;
