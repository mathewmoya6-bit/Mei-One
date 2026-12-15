
const https = require("https");

const PRODUCTION_URL = "https://api.safaricom.co.ke";
const SANDBOX_URL = "https://sandbox.safaricom.co.ke";

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Normalize Kenyan mobile numbers to 254XXXXXXXXX.
 */
function normalizePhone(value) {
  let phone = clean(value).replace(/[\s()+-]/g, "");

  if (phone.startsWith("0")) {
    phone = `254${phone.slice(1)}`;
  } else if (phone.startsWith("7") || phone.startsWith("1")) {
    phone = `254${phone}`;
  }

  return /^254[17]\d{8}$/.test(phone) ? phone : null;
}

/**
 * Generate Daraja timestamp using Nairobi local time.
 */
function getDarajaTimestamp() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    if (part.type !== "literal") {
      values[part.type] = part.value;
    }
  }

  return (
    values.year +
    values.month +
    values.day +
    values.hour +
    values.minute +
    values.second
  );
}

/**
 * Validate Daraja configuration.
 *
 * Pass the credentials from the relevant Render environment variables.
 */
function validateConfig(config) {
  if (!config || typeof config !== "object") {
    throw new Error("M-Pesa configuration is missing");
  }

  const required = [
    "consumerKey",
    "consumerSecret",
    "passkey",
    "shortcode",
    "environment"
  ];

  for (const field of required) {
    if (!clean(config[field])) {
      throw new Error(`Missing M-Pesa configuration: ${field}`);
    }
  }

  if (!["production", "sandbox"].includes(
    clean(config.environment).toLowerCase()
  )) {
    throw new Error("M-Pesa environment must be production or sandbox");
  }

  if (clean(config.transactionType || "CustomerPayBillOnline") !==
      "CustomerPayBillOnline") {
    throw new Error("Transaction type must be CustomerPayBillOnline");
  }

  if (!/^\d{5,7}$/.test(clean(config.shortcode))) {
    throw new Error("Invalid M-Pesa shortcode");
  }

  return true;
}

/**
 * Select the correct Safaricom API base URL.
 */
function getBaseUrl(config) {
  return clean(config.environment).toLowerCase() === "production"
    ? PRODUCTION_URL
    : SANDBOX_URL;
}

/**
 * Perform a JSON HTTP request with a timeout.
 */
async function requestJson(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal
    });

    const responseText = await response.text();

    let result;

    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error(
        `Safaricom returned an invalid response (HTTP ${response.status})`
      );
    }

    if (!response.ok) {
      const error = new Error(
        `Safaricom request failed (HTTP ${response.status})`
      );

      error.statusCode = response.status;
      error.providerResponse = result;

      throw error;
    }

    return result;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(
        "M-Pesa request timed out. Its outcome may be uncertain; reconcile before retrying."
      );
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Generate a Daraja OAuth access token.
 */
async function getAccessToken(config) {
  validateConfig(config);

  const baseUrl = getBaseUrl(config);

  const credentials = Buffer.from(
    `${config.consumerKey}:${config.consumerSecret}`
  ).toString("base64");

  const result = await requestJson(
    `${baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
    {
      method: "GET",
      headers: {
        Authorization: `Basic ${credentials}`,
        Accept: "application/json"
      }
    }
  );

  const accessToken = clean(result.access_token);

  if (!accessToken) {
    throw new Error("Safaricom did not return an access token");
  }

  return accessToken;
}

/**
 * Initiate a CustomerPayBillOnline STK Push.
 *
 * Important:
 * - This only submits the STK request.
 * - It does not confirm payment.
 * - A successful callback must verify and finalize payment.
 */
async function initiateStkPush(config, payment) {
  validateConfig(config);

  if (!payment || typeof payment !== "object") {
    throw new Error("Payment details are required");
  }

  const phone = normalizePhone(payment.phoneNumber);

  if (!phone) {
    throw new Error("A valid Kenyan M-Pesa phone number is required");
  }

  const amount = Number(payment.amount);

  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Payment amount must be a positive whole number");
  }

  const accountReference = clean(payment.accountReference);

  if (!accountReference || accountReference.length > 12) {
    throw new Error("Account reference must contain 1 to 12 characters");
  }

  const description = clean(
    payment.transactionDescription || "MEI One payment"
  ).slice(0, 100);

  const timestamp = getDarajaTimestamp();
  const accessToken = await getAccessToken(config);

  const password = Buffer.from(
    `${config.shortcode}${config.passkey}${timestamp}`
  ).toString("base64");

  const callbackUrl = clean(config.callbackUrl);

  if (!callbackUrl || !callbackUrl.startsWith("https://")) {
    throw new Error("A valid HTTPS M-Pesa callback URL is required");
  }

  const baseUrl = getBaseUrl(config);

  const result = await requestJson(
    `${baseUrl}/mpesa/stkpush/v1/processrequest`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        BusinessShortCode: config.shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: phone,
        PartyB: config.shortcode,
        PhoneNumber: phone,
        CallBackURL: callbackUrl,
        AccountReference: accountReference,
        TransactionDesc: description
      })
    }
  );

  const responseCode = clean(result.ResponseCode);
  const checkoutRequestId = clean(result.CheckoutRequestID);
  const merchantRequestId = clean(result.MerchantRequestID);

  if (responseCode !== "0" || !checkoutRequestId) {
    const error = new Error(
      clean(result.ResponseDescription) ||
      "Safaricom did not accept the STK request"
    );

    error.providerResponse = result;
    error.stkRejected = true;

    throw error;
  }

  return {
    success: true,
    responseCode,
    responseDescription: clean(result.ResponseDescription),
    customerMessage: clean(result.CustomerMessage),
    checkoutRequestId,
    merchantRequestId,
    phoneNumber: phone,
    amount,
    shortcode: config.shortcode,
    transactionType: "CustomerPayBillOnline",
    timestamp
  };
}

module.exports = {
  normalizePhone,
  getDarajaTimestamp,
  validateConfig,
  getAccessToken,
  initiateStkPush
};
