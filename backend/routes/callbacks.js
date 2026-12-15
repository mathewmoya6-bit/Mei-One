
const express = require("express");

const router = express.Router();

const MAX_BODY_BYTES = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 20000;

const CALLBACK_FUNCTIONS = {
  shop: "shop-registration-mpesa-callback",
  provider: "provider-setup-mpesa-callback",
  marketplace: "marketplace-mpesa-callback"
};

function getSupabaseBaseUrl() {
  const value = String(process.env.SUPABASE_URL || "").trim();

  if (!value) {
    throw new Error("SUPABASE_URL is not configured");
  }

  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw new Error("SUPABASE_URL is invalid");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("SUPABASE_URL must use HTTPS");
  }

  return parsed.origin;
}

function isValidCallback(payload) {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const callback = payload.Body?.stkCallback;

  if (!callback || typeof callback !== "object") {
    return false;
  }

  const checkoutId = String(
    callback.CheckoutRequestID || ""
  ).trim();

  const resultCode = Number(callback.ResultCode);

  return (
    checkoutId.length >= 5 &&
    checkoutId.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(checkoutId) &&
    Number.isInteger(resultCode)
  );
}

async function forwardCallback(service, req, res) {
  const functionName = CALLBACK_FUNCTIONS[service];

  if (!functionName) {
    return res.status(404).json({
      success: false,
      message: "Unknown payment callback service."
    });
  }

  let body;

  try {
    body = JSON.stringify(req.body);
  } catch {
    return res.status(400).json({
      success: false,
      message: "Invalid callback payload."
    });
  }

  if (
    !body ||
    Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES
  ) {
    return res.status(413).json({
      success: false,
      message: "Callback payload is too large."
    });
  }

  if (!isValidCallback(req.body)) {
    return res.status(400).json({
      success: false,
      message: "Invalid Safaricom STK callback."
    });
  }

  const checkoutRequestId = String(
    req.body.Body.stkCallback.CheckoutRequestID
  ).trim();

  let controller;
  let timeout;

  try {
    const baseUrl = getSupabaseBaseUrl();

    const callbackUrl =
      `${baseUrl}/functions/v1/${functionName}`;

    controller = new AbortController();

    timeout = setTimeout(() => {
      controller.abort();
    }, UPSTREAM_TIMEOUT_MS);

    const upstream = await fetch(callbackUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body,
      signal: controller.signal
    });

    const responseText = await upstream.text();

    let responseBody;

    try {
      responseBody = JSON.parse(responseText);
    } catch {
      responseBody = {
        success: upstream.ok,
        message: upstream.ok
          ? "Callback forwarded."
          : "Payment callback processing failed."
      };
    }

    if (!upstream.ok) {
      console.error(
        "Supabase payment callback returned an error:",
        {
          service,
          status: upstream.status,
          checkoutRequestId
        }
      );
    }

    return res
      .status(upstream.status)
      .set("Cache-Control", "no-store")
      .json(responseBody);

  } catch (error) {
    const timedOut = error.name === "AbortError";

    console.error("Payment callback forwarding failed:", {
      service,
      checkoutRequestId,
      reason: timedOut
        ? "Supabase callback request timed out"
        : error.message
    });

    return res.status(503).json({
      success: false,
      acknowledged: false,
      message: "Payment callback forwarding is temporarily unavailable.",
      checkoutRequestId
    });

  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

// Safaricom calls these endpoints directly.
// Do not require browser authentication here.

router.post("/shop", (req, res) => {
  return forwardCallback("shop", req, res);
});

router.post("/provider", (req, res) => {
  return forwardCallback("provider", req, res);
});

router.post("/marketplace", (req, res) => {
  return forwardCallback("marketplace", req, res);
});

// Diagnostic endpoint: does not expose credentials.

router.get("/status", (req, res) => {
  return res.status(200).json({
    success: true,
    service: "MEI One M-Pesa callback bridge",
    status: "ready",
    callbacks: {
      shop: "/api/callbacks/shop",
      provider: "/api/callbacks/provider",
      marketplace: "/api/callbacks/marketplace"
    },
    supabaseConfigured: Boolean(
      process.env.SUPABASE_URL
    )
  });
});

module.exports = router;
