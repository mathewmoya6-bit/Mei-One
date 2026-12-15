
const express = require("express");

const { authenticate } = require("../middleware/auth");

const router = express.Router();

const FUNCTIONS = {
  stkPush: "marketplace-mpesa-stkpush",
  paymentStatus: "marketplace-mpesa-status"
};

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

async function callSupabaseFunction(functionName, accessToken, body) {
  const { url, anonKey } = getSupabaseConfig();

  const endpoint =
    `${url}/functions/v1/${functionName}`;

  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, 30000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${accessToken}`,
        "apikey": anonKey,
        "Accept": "application/json"
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    const responseText = await response.text();

    let result;

    try {
      result = JSON.parse(responseText);
    } catch {
      result = {
        success: false,
        error: "The marketplace payment service returned an invalid response."
      };
    }

    return {
      status: response.status,
      ok: response.ok,
      data: result
    };

  } finally {
    clearTimeout(timeout);
  }
}

function sendUpstreamResponse(res, result) {
  return res.status(result.status).json(result.data);
}

// ---------------------------------------------------------
// 1. Initiate marketplace order payment
// ---------------------------------------------------------

router.post("/stk-push", authenticate, async (req, res) => {
  try {
    const orderId = String(
      req.body?.order_id || ""
    ).trim();

    const phoneNumber = String(
      req.body?.phone_number ||
      req.body?.phone ||
      req.body?.customer_phone ||
      ""
    ).trim();

    if (!isValidUuid(orderId)) {
      return res.status(400).json({
        success: false,
        message: "A valid marketplace order ID is required."
      });
    }

    if (!phoneNumber) {
      return res.status(400).json({
        success: false,
        message: "An M-Pesa phone number is required."
      });
    }

    const result = await callSupabaseFunction(
      FUNCTIONS.stkPush,
      req.accessToken,
      {
        order_id: orderId,
        phone_number: phoneNumber
      }
    );

    return sendUpstreamResponse(res, result);

  } catch (error) {
    console.error(
      "Marketplace STK route failed:",
      error.message
    );

    return res.status(
      error.name === "AbortError" ? 504 : 500
    ).json({
      success: false,
      message: error.name === "AbortError"
        ? "Payment request timed out. Check payment status before retrying."
        : "Unable to initiate marketplace payment."
    });
  }
});

// ---------------------------------------------------------
// 2. Retrieve marketplace payment status
// ---------------------------------------------------------

router.post("/payment-status", authenticate, async (req, res) => {
  try {
    const orderId = String(
      req.body?.order_id || ""
    ).trim();

    if (!isValidUuid(orderId)) {
      return res.status(400).json({
        success: false,
        message: "A valid marketplace order ID is required."
      });
    }

    const result = await callSupabaseFunction(
      FUNCTIONS.paymentStatus,
      req.accessToken,
      {
        order_id: orderId
      }
    );

    return sendUpstreamResponse(res, result);

  } catch (error) {
    console.error(
      "Marketplace payment status route failed:",
      error.message
    );

    return res.status(
      error.name === "AbortError" ? 504 : 500
    ).json({
      success: false,
      message: error.name === "AbortError"
        ? "Payment status check timed out. Please try again."
        : "Unable to retrieve marketplace payment status."
    });
  }
});

// ---------------------------------------------------------
// 3. Route health check
// ---------------------------------------------------------

router.get("/status", (req, res) => {
  return res.status(200).json({
    success: true,
    service: "MEI One marketplace API",
    status: "ready",
    paymentMethods: ["mpesa"],
    shortcode: "4095377",
    transactionType: "CustomerPayBillOnline",
    endpoints: {
      stkPush: "POST /api/marketplace/stk-push",
      paymentStatus: "POST /api/marketplace/payment-status"
    }
  });
});

module.exports = router;
