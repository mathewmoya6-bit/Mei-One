
const express = require("express");

const {
  authenticate,
  requireRole
} = require("../middleware/auth");

const {
  validateConfig,
  getAccessToken
} = require("../services/mpesa");

const router = express.Router();

const adminOnly = [
  authenticate,
  requireRole("SUPER_ADMIN", "ADMIN")
];

/**
 * Build the existing shop/marketplace Daraja configuration.
 */
function getMainMpesaConfig() {
  return {
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    passkey: process.env.MPESA_PASSKEY,
    shortcode: process.env.MPESA_SHORTCODE,
    environment: process.env.MPESA_ENV,
    transactionType: "CustomerPayBillOnline",
    callbackUrl: process.env.MPESA_CALLBACK_URL
  };
}

/**
 * Build the existing provider setup Daraja configuration.
 */
function getProviderMpesaConfig() {
  return {
    consumerKey: process.env.PROVIDER_SETUP_MPESA_CONSUMER_KEY,
    consumerSecret: process.env.PROVIDER_SETUP_MPESA_CONSUMER_SECRET,
    passkey: process.env.PROVIDER_SETUP_MPESA_PASSKEY,
    shortcode: process.env.PROVIDER_SETUP_MPESA_SHORTCODE,
    environment: process.env.PROVIDER_SETUP_MPESA_ENVIRONMENT,
    transactionType:
      process.env.PROVIDER_SETUP_MPESA_TRANSACTION_TYPE ||
      "CustomerPayBillOnline",
    callbackUrl: process.env.PROVIDER_SETUP_MPESA_CALLBACK_URL
  };
}

/**
 * Return safe configuration information.
 * Never return credentials or passkeys.
 */
function configurationSummary(config) {
  return {
    configured: Boolean(
      config.consumerKey &&
      config.consumerSecret &&
      config.passkey &&
      config.shortcode &&
      config.environment &&
      config.callbackUrl
    ),
    environment: config.environment || "not configured",
    shortcode: config.shortcode || "not configured",
    transactionType: config.transactionType,
    callbackUrlConfigured: Boolean(config.callbackUrl),
    credentialsPresent: {
      consumerKey: Boolean(config.consumerKey),
      consumerSecret: Boolean(config.consumerSecret),
      passkey: Boolean(config.passkey)
    }
  };
}

/**
 * GET /api/mpesa/status
 *
 * Administrator-only configuration status.
 */
router.get("/status", ...adminOnly, (req, res) => {
  const mainConfig = getMainMpesaConfig();
  const providerConfig = getProviderMpesaConfig();

  return res.status(200).json({
    success: true,
    application: "MEI One",
    paymentGateway: "Safaricom Daraja",
    shortcode: "4095377",
    services: {
      shopAndMarketplace: configurationSummary(mainConfig),
      providerSetup: configurationSummary(providerConfig)
    }
  });
});

/**
 * POST /api/mpesa/connection-test
 *
 * Tests OAuth connectivity without initiating an STK payment.
 *
 * Request:
 * {
 *   "service": "shop"
 * }
 *
 * Or:
 * {
 *   "service": "provider"
 * }
 */
router.post(
  "/connection-test",
  ...adminOnly,
  async (req, res) => {
    try {
      const service = String(req.body?.service || "shop")
        .trim()
        .toLowerCase();

      let config;

      if (service === "shop" || service === "marketplace") {
        config = getMainMpesaConfig();
      } else if (service === "provider") {
        config = getProviderMpesaConfig();
      } else {
        return res.status(400).json({
          success: false,
          message: "Service must be shop, marketplace or provider."
        });
      }

      validateConfig(config);

      if (
        config.shortcode !== "4095377" ||
        config.transactionType !== "CustomerPayBillOnline"
      ) {
        return res.status(400).json({
          success: false,
          message: "The configured PayBill or transaction type is incorrect."
        });
      }

      const accessToken = await getAccessToken(config);

      return res.status(200).json({
        success: true,
        message: "Daraja OAuth connection successful.",
        service,
        environment: config.environment,
        shortcode: config.shortcode,
        transactionType: config.transactionType,
        authenticated: Boolean(accessToken),
        stkInitiated: false
      });
    } catch (error) {
      console.error(
        "M-Pesa connection test failed:",
        error.message
      );

      return res.status(503).json({
        success: false,
        message: "Daraja connection test failed.",
        details:
          process.env.NODE_ENV === "production"
            ? "Check the Render M-Pesa environment variables and Daraja credentials."
            : error.message
      });
    }
  }
);

module.exports = router;
