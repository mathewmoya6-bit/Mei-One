
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");

const app = express();

const PORT = process.env.PORT || 10000;

// Security
app.use(helmet());

const allowedOrigins = String(
  process.env.FRONTEND_ORIGINS ||
  "https://mei-one.com,https://www.mei-one.com"
)
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    // Allow server-to-server calls and same-origin/non-browser requests.
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error("Origin is not allowed by MEI One CORS policy"));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "apikey",
    "x-request-id"
  ]
}));

// Request parsing
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// Logging
app.use(morgan("combined"));

// Health check
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    application: "MEI One Backend",
    status: "running",
    environment: process.env.NODE_ENV || "production"
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "healthy",
    timestamp: new Date().toISOString()
  });
});

// API routes
app.use("/api/mpesa", require("./routes/mpesa"));
app.use("/api/callbacks", require("./routes/callbacks"));
app.use("/api/shops", require("./routes/shops"));
app.use("/api/providers", require("./routes/providers"));
app.use("/api/marketplace", require("./routes/marketplace"));
app.use("/api/admin", require("./routes/admin"));

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "API endpoint not found",
    path: req.originalUrl
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error("MEI ONE API ERROR:", err);

  res.status(err.status || 500).json({
    success: false,
    message: process.env.NODE_ENV === "production"
      ? "An internal server error occurred"
      : err.message
  });
});

// Start server
app.listen(PORT, "0.0.0.0", () => {
  console.log(`MEI One Backend running on port ${PORT}`);
});

module.exports = app;
