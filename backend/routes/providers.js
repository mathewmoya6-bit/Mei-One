
const express = require("express");

const { authenticate } = require("../middleware/auth");

const router = express.Router();

const PROVIDER_STK_FUNCTION = "provider-setup-mpesa-stkpush";

function isValidUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    String(value || "").trim()
  );
}

function normalizePhone(value) {
  let phone = String(value || "").trim().replace(/[\s()+-]/g, "");

  if (phone.startsWith("0")) {
    phone = `254${phone.slice(1)}`;
  } else if (phone.startsWith("7") || phone.startsWith("1")) {
    phone = `254${phone}`;
  }

  return /^254[17]\d{8}$/.test(phone) ? phone : null;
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

// Applicant initiates their own approved setup payment.
// The Supabase function verifies application ownership,
// package fee, payment status and payment attempt.

router.post("/setup-payment", authenticate, async (req, res) => {
  try {
    const applicationId = String(
      req.body?.application_id || ""
    ).trim();

    const phoneNumber = normalizePhone(
      req.body?.phone_number
    );

    if (!isValidUuid(applicationId)) {
      return res.status(400).json({
        success: false,
        message: "A valid application_id is required."
      });
    }

    if (!phoneNumber) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid Kenyan M-Pesa phone number."
      });
    }

    const { url, anonKey } = getSupabaseConfig();

    const endpoint =
      `${url}/functions/v1/${PROVIDER_STK_FUNCTION}`;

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
          application_id: applicationId,
          phone_number: phoneNumber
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
        message: "The provider payment service returned an invalid response."
      };
    }

    if (!upstream.ok) {
      return res.status(upstream.status).json({
        success: false,
        message:
          result.error ||
          result.message ||
          "Unable to initiate provider setup payment."
      });
    }

    return res.status(200).json({
      success: true,
      message:
        result.message ||
        "Provider setup payment request processed.",
      payment_id: result.payment_id,
      amount: result.amount,
      currency: result.currency || "KES",
      account_reference: result.account_reference,
      checkout_request_id: result.checkout_request_id,
      shortcode: result.shortcode,
      transaction_type: result.transaction_type
    });

  } catch (error) {
    console.error(
      "Provider setup payment route failed:",
      error.message
    );

    return res.status(
      error.name === "AbortError" ? 504 : 500
    ).json({
      success: false,
      message: error.name === "AbortError"
        ? "Provider payment service timed out. Check the payment status before retrying."
        : "Unable to process provider setup payment."
    });
  }
});

// Provider route health check.

router.get("/status", (req, res) => {
  return res.status(200).json({
    success: true,
    service: "MEI One provider registration",
    status: "ready",
    paymentWorkflow: "Supabase provider setup STK"
  });
});

module.exports = router;
