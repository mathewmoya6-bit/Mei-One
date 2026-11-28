
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#071a2f">
  <meta name="description" content="MEI One marketplace M-Pesa payment audit dashboard.">
  <title>M-Pesa Audit | MEI One Admin</title>

  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">

  <style>
    :root {
      --navy: #071a2f;
      --navy2: #102a46;
      --green: #00d68f;
      --green2: #00ff88;
      --bg: #f4f7fb;
      --white: #fff;
      --text: #172b42;
      --muted: #718096;
      --border: #e4eaf1;
      --red: #dc3545;
      --orange: #d97706;
      --blue: #2563eb;
      --shadow: 0 8px 28px rgba(7,26,47,.07);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: Inter, Arial, sans-serif;
      font-size: 14px;
    }

    button, input, select { font: inherit; }

    .topbar {
      min-height: 68px;
      padding: 14px 24px;
      background: var(--navy);
      color: white;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }

    .brand {
      font-weight: 800;
      font-size: 19px;
      letter-spacing: -.5px;
    }

    .brand span { color: var(--green2); }

    .top-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .topbar a {
      color: #dce8f4;
      text-decoration: none;
    }

    .topbar a:hover { color: var(--green2); }

    .container {
      width: min(1440px, calc(100% - 36px));
      margin: 28px auto 60px;
    }

    .heading {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 18px;
      flex-wrap: wrap;
      margin-bottom: 22px;
    }

    h1 {
      margin: 0 0 8px;
      font-size: clamp(23px, 3vw, 30px);
      letter-spacing: -.8px;
    }

    .subtitle { color: var(--muted); line-height: 1.6; }

    .actions {
      display: flex;
      gap: 9px;
      flex-wrap: wrap;
    }

    .btn {
      border: 0;
      border-radius: 8px;
      padding: 10px 15px;
      cursor: pointer;
      font-weight: 700;
      transition: .15s ease;
    }

    .btn:disabled {
      opacity: .55;
      cursor: not-allowed;
    }

    .btn-primary {
      background: var(--green);
      color: var(--navy);
    }

    .btn-primary:hover:not(:disabled) { background: var(--green2); }

    .btn-dark {
      background: var(--navy);
      color: white;
    }

    .btn-light {
      background: white;
      border: 1px solid var(--border);
      color: var(--text);
    }

    .notice {
      padding: 13px 16px;
      margin-bottom: 18px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: white;
      line-height: 1.55;
    }

    .notice.warning {
      border-color: #f4d59a;
      background: #fffaf0;
      color: #80520c;
    }

    .notice.error {
      border-color: #f1b8bd;
      background: #fff5f5;
      color: #9b1c27;
    }

    .notice.success {
      border-color: #a8e8d0;
      background: #f0fff8;
      color: #126b4b;
    }

    .hidden { display: none !important; }

    .summary-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 18px;
    }

    .metric {
      padding: 19px;
      background: white;
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      min-width: 0;
    }

    .metric-label {
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: .5px;
    }

    .metric-value {
      font-size: 28px;
      font-weight: 800;
      margin-top: 10px;
      color: var(--navy);
      overflow-wrap: anywhere;
    }

    .metric-note {
      margin-top: 5px;
      color: var(--muted);
      font-size: 11px;
    }

    .panel {
      background: white;
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      margin-bottom: 18px;
      overflow: hidden;
    }

    .panel-header {
      padding: 17px 19px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }

    .panel-header h2 {
      font-size: 16px;
      margin: 0;
    }

    .filters {
      padding: 16px 19px;
      display: grid;
      grid-template-columns: 2fr 1fr 1fr auto;
      gap: 10px;
      border-bottom: 1px solid var(--border);
    }

    .field {
      min-width: 0;
      width: 100%;
      padding: 10px 11px;
      border: 1px solid #dbe3ec;
      border-radius: 8px;
      outline: none;
      background: white;
      color: var(--text);
    }

    .field:focus {
      border-color: var(--green);
      box-shadow: 0 0 0 3px rgba(0,214,143,.12);
    }

    .table-wrap { overflow-x: auto; }

    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 1050px;
    }

    th, td {
      text-align: left;
      padding: 13px 15px;
      border-bottom: 1px solid #edf1f5;
      vertical-align: top;
    }

    th {
      background: #f8fafc;
      color: #617286;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: .5px;
      white-space: nowrap;
    }

    td { font-size: 12px; }

    tbody tr:hover { background: #fbfdfd; }

    .strong { font-weight: 700; color: var(--navy); }

    .muted { color: var(--muted); }

    .mono {
      font-family: Consolas, monospace;
      overflow-wrap: anywhere;
    }

    .status, .severity {
      display: inline-block;
      padding: 5px 8px;
      border-radius: 20px;
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      white-space: nowrap;
    }

    .status-paid { background: #e5fbf1; color: #08794d; }
    .status-processing { background: #fff4d9; color: #946000; }
    .status-failed, .status-cancelled { background: #ffe8e9; color: #a51f2b; }
    .status-other { background: #edf2f7; color: #526274; }

    .severity-critical { background: #ffe6e7; color: #a51f2b; }
    .severity-warning { background: #fff2d6; color: #8c5900; }
    .severity-info { background: #e8f1ff; color: #1d55a5; }

    .finding {
      margin: 0 0 8px;
      max-width: 340px;
      line-height: 1.5;
    }

    .finding:last-child { margin-bottom: 0; }

    .finding-code {
      display: block;
      font-size: 10px;
      font-weight: 800;
      margin-bottom: 3px;
      overflow-wrap: anywhere;
    }

    .empty {
      text-align: center;
      padding: 38px 18px;
      color: var(--muted);
    }

    .table-footer {
      padding: 14px 19px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }

    .pagination {
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .page-label { color: var(--muted); font-size: 12px; }

    .footer-note {
      color: var(--muted);
      font-size: 11px;
      line-height: 1.6;
      margin-top: 18px;
    }

    .loading {
      padding: 35px;
      text-align: center;
      color: var(--muted);
    }

    .spinner {
      width: 23px;
      height: 23px;
      border: 3px solid #dfe9e5;
      border-top-color: var(--green);
      border-radius: 50%;
      margin: 0 auto 12px;
      animation: spin .8s linear infinite;
    }

    @keyframes spin { to { transform: rotate(360deg); } }

    @media (max-width: 900px) {
      .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .filters { grid-template-columns: 1fr 1fr; }
    }

    @media (max-width: 560px) {
      .container { width: calc(100% - 22px); margin-top: 19px; }
      .topbar { padding: 14px; }
      .summary-grid { gap: 9px; }
      .metric { padding: 14px; }
      .metric-value { font-size: 23px; }
      .filters { grid-template-columns: 1fr; }
      .heading { display: block; }
      .actions { margin-top: 15px; }
    }
  </style>
</head>

<body>
  <header class="topbar">
    <div class="brand">MEI <span>ONE</span> | ADMIN</div>
    <nav class="top-actions">
      <a href="../admin.html">Admin Home</a>
      <a href="../admin-login.html">Sign in</a>
    </nav>
  </header>

  <main class="container">
    <section class="heading">
      <div>
        <h1>M-Pesa Payment Audit</h1>
        <div class="subtitle">
          Review marketplace M-Pesa payments, order matching and payment inconsistencies.
          Audit window: latest 90 days.
        </div>
      </div>

      <div class="actions">
        <button id="refreshBtn" class="btn btn-primary" type="button">
          Refresh audit
        </button>
        <button id="exportBtn" class="btn btn-dark" type="button" disabled>
          Export current page
        </button>
      </div>
    </section>

    <div id="message" class="notice hidden" role="status" aria-live="polite"></div>

    <div id="loading" class="panel loading">
      <div class="spinner"></div>
      Loading payment audit…
    </div>

    <section id="dashboard" class="hidden">
      <div class="summary-grid">
        <article class="metric">
          <div class="metric-label">Records on current page</div>
          <div class="metric-value" id="totalRecords">0</div>
          <div class="metric-note">Current page only</div>
        </article>

        <article class="metric">
          <div class="metric-label">Paid</div>
          <div class="metric-value" id="paidCount">0</div>
          <div class="metric-note">Current page only</div>
        </article>

        <article class="metric">
          <div class="metric-label">Processing</div>
          <div class="metric-value" id="processingCount">0</div>
          <div class="metric-note">Current page only</div>
        </article>

        <article class="metric">
          <div class="metric-label">Failed / Cancelled</div>
          <div class="metric-value" id="failedCount">0</div>
          <div class="metric-note">Current page only</div>
        </article>

        <article class="metric">
          <div class="metric-label">Critical findings</div>
          <div class="metric-value" id="criticalCount">0</div>
          <div class="metric-note">Finding count on current page</div>
        </article>

        <article class="metric">
          <div class="metric-label">Warnings</div>
          <div class="metric-value" id="warningCount">0</div>
          <div class="metric-note">Finding count on current page</div>
        </article>

        <article class="metric">
          <div class="metric-label">Requires review</div>
          <div class="metric-value" id="reviewCount">0</div>
          <div class="metric-note">Records on current page</div>
        </article>

        <article class="metric">
          <div class="metric-label">Total matching records</div>
          <div class="metric-value" id="matchingCount">0</div>
          <div class="metric-note">Across the 90-day audit window</div>
        </article>
      </div>

      <section class="panel">
        <div class="panel-header">
          <h2>Marketplace payment records</h2>
          <span id="pageInfo" class="muted">Page 1</span>
        </div>

        <div class="filters">
          <input
            id="searchInput"
            class="field"
            type="search"
            placeholder="Search order, payment, receipt or checkout reference"
            autocomplete="off"
          >

          <select id="statusFilter" class="field">
            <option value="">All payment statuses</option>
            <option value="paid">Paid</option>
            <option value="processing">Processing</option>
            <option value="failed">Failed</option>
            <option value="cancelled">Cancelled</option>
          </select>

          <select id="severityFilter" class="field">
            <option value="">All finding severities</option>
            <option value="critical">Critical</option>
            <option value="warning">Warning</option>
            <option value="info">Information</option>
          </select>

          <button id="clearBtn" class="btn btn-light" type="button">
            Clear filters
          </button>
        </div>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Payment ID</th>
                <th>Amount</th>
                <th>Payment status</th>
                <th>Order status</th>
                <th>M-Pesa receipt</th>
                <th>Checkout reference</th>
                <th>Findings</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody id="recordsBody">
              <tr>
                <td colspan="9" class="empty">No audit records loaded.</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="table-footer">
          <div id="resultCount" class="page-label">No records</div>

          <div class="pagination">
            <button id="prevBtn" class="btn btn-light" type="button" disabled>
              Previous
            </button>
            <span id="pageLabel" class="page-label">Page 1</span>
            <button id="nextBtn" class="btn btn-light" type="button" disabled>
              Next
            </button>
          </div>
        </div>
      </section>

      <div class="footer-note">
        <strong>Read-only audit:</strong>
        This dashboard retrieves payment and order information for review.
        It does not change payment records, update orders, initiate refunds,
        initiate M-Pesa requests or automatically resolve findings.
        Summary counts are calculated from the current page unless explicitly
        labelled as total matching records.
      </div>
    </section>
  </main>

  <!-- Supabase browser library must load before config.js. -->
  <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
  <script src="../js/config.js"></script>

  <script>
    (() => {
      "use strict";

      const PROJECT_URL =
        "https://tsvejnzxrxrrecgquxbq.supabase.co";

      const FUNCTION_NAME = "marketplace-mpesa-audit";
      const PAGE_SIZE = 50;

      const supabase =
        window.MEI_SUPABASE ||
        window.supabaseClient;

      const config =
        window.MEI_CONFIG ||
        window.MEI_SUPABASE_CONFIG ||
        {};

      const apiKey =
        config.supabaseKey ||
        config.anonKey ||
        config.publishableKey ||
        window.supabaseKey ||
        "";

      const state = {
        records: [],
        total: 0,
        offset: 0,
        limit: PAGE_SIZE,
        hasMore: false,
        loading: false
      };

      const $ = (id) => document.getElementById(id);

      const elements = {
        message: $("message"),
        loading: $("loading"),
        dashboard: $("dashboard"),
        refresh: $("refreshBtn"),
        export: $("exportBtn"),
        body: $("recordsBody"),
        search: $("searchInput"),
        status: $("statusFilter"),
        severity: $("severityFilter"),
        previous: $("prevBtn"),
        next: $("nextBtn")
      };

      function showMessage(text, type = "") {
        elements.message.textContent = text;
        elements.message.className =
          "notice" + (type ? " " + type : "");
      }

      function hideMessage() {
        elements.message.className = "notice hidden";
        elements.message.textContent = "";
      }

      function setLoading(active) {
        state.loading = active;
        elements.loading.classList.toggle("hidden", !active);
        elements.refresh.disabled = active;
        elements.export.disabled =
          active || state.records.length === 0;
      }

      function escapeHtml(value) {
        return String(value ?? "").replace(
          /[&<>"']/g,
          (character) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#039;"
          })[character]
        );
      }

      function formatMoney(amount, currency = "KES") {
        const number = Number(amount);

        if (!Number.isFinite(number)) {
          return "—";
        }

        return new Intl.NumberFormat("en-KE", {
          style: "currency",
          currency: currency || "KES",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2
        }).format(number);
      }

      function formatDate(value) {
        if (!value) return "—";

        const date = new Date(value);

        if (Number.isNaN(date.getTime())) {
          return "—";
        }

        return date.toLocaleString("en-KE", {
          dateStyle: "medium",
          timeStyle: "short"
        });
      }

      function statusClass(status) {
        const value = String(status || "").toLowerCase();

        if (value === "paid") return "status-paid";
        if (value === "processing") return "status-processing";

        if (value === "failed") return "status-failed";
        if (value === "cancelled" || value === "canceled") {
          return "status-cancelled";
        }

        return "status-other";
      }

      function statusBadge(status) {
        const value = String(status || "unknown");

        return `<span class="status ${statusClass(value)}">${escapeHtml(value)}</span>`;
      }

      function severityClass(severity) {
        const value = String(severity || "").toLowerCase();

        if (value === "critical") return "severity-critical";
        if (value === "warning") return "severity-warning";

        return "severity-info";
      }

      function renderFindings(findings) {
        if (!Array.isArray(findings) || findings.length === 0) {
          return '<span class="muted">No findings returned</span>';
        }

        return findings.map((finding) => {
          const severity = String(
            finding.severity || "info"
          ).toLowerCase();

          return `
            <div class="finding">
              <span class="severity ${severityClass(severity)}">
                ${escapeHtml(severity)}
              </span>
              <span class="finding-code">
                ${escapeHtml(finding.code || "UNKNOWN")}
              </span>
              <span>${escapeHtml(finding.description || "")}</span>
            </div>
          `;
        }).join("");
      }

      function getFilteredRecords() {
        const query = elements.search.value.trim().toLowerCase();
        const status = elements.status.value.toLowerCase();
        const severity = elements.severity.value.toLowerCase();

        return state.records.filter((record) => {
          const searchable = [
            record.order_number,
            record.payment_id,
            record.order_id,
            record.transaction_reference,
            record.external_reference,
            record.payment_status,
            record.order_status
          ].join(" ").toLowerCase();

          const matchesSearch =
            !query || searchable.includes(query);

          const matchesStatus =
            !status ||
            String(record.payment_status || "").toLowerCase() === status;

          const findings = Array.isArray(record.findings)
            ? record.findings
            : [];

          const matchesSeverity =
            !severity ||
            findings.some(
              (item) =>
                String(item.severity || "").toLowerCase() === severity
            );

          return matchesSearch && matchesStatus && matchesSeverity;
        });
      }

      function renderRows() {
        const records = getFilteredRecords();

        if (!records.length) {
          elements.body.innerHTML = `
            <tr>
              <td colspan="9" class="empty">
                No records match the current filters on this page.
              </td>
            </tr>
          `;

          $("resultCount").textContent =
            `0 matching records on this page`;

          return;
        }

        elements.body.innerHTML = records.map((record) => `
          <tr>
            <td>
              <div class="strong">${escapeHtml(record.order_number || "Unknown order")}</div>
              <div class="muted mono">${escapeHtml(record.order_id || "")}</div>
            </td>

            <td class="mono">${escapeHtml(record.payment_id || "—")}</td>

            <td class="strong">
              ${escapeHtml(formatMoney(record.amount, record.currency))}
            </td>

            <td>${statusBadge(record.payment_status)}</td>

            <td>
              ${statusBadge(record.order_payment_status)}
              <div class="muted" style="margin-top:5px">
                ${escapeHtml(record.order_status || "—")}
              </div>
            </td>

            <td class="mono">
              ${escapeHtml(record.transaction_reference || "—")}
            </td>

            <td class="mono">
              ${escapeHtml(record.external_reference || "—")}
            </td>

            <td>${renderFindings(record.findings)}</td>

            <td>${escapeHtml(formatDate(record.created_at))}</td>
          </tr>
        `).join("");

        $("resultCount").textContent =
          `${records.length} displayed of ${state.records.length} records on this page`;
      }

      function renderSummary(summary, pagination) {
        const value = (key) => Number(summary?.[key] || 0);

        $("totalRecords").textContent =
          value("records_on_page");

        $("paidCount").textContent = value("paid");
        $("processingCount").textContent =
          value("processing");

        $("failedCount").textContent =
          value("failed") + value("cancelled");

        $("criticalCount").textContent =
          value("critical_findings");

        $("warningCount").textContent =
          value("warning_findings");

        $("reviewCount").textContent =
          value("records_requiring_review");

        $("matchingCount").textContent =
          Number(pagination?.total || 0);

        const page = Math.floor(state.offset / PAGE_SIZE) + 1;

        $("pageInfo").textContent = `Page ${page}`;
        $("pageLabel").textContent = `Page ${page}`;

        elements.previous.disabled =
          state.offset <= 0 || state.loading;

        elements.next.disabled =
          !state.hasMore || state.loading;
      }

      async function getAccessToken() {
        if (!supabase?.auth) {
          throw new Error(
            "MEI Supabase client was not initialized. Check the Supabase CDN and public/js/config.js."
          );
        }

        const { data, error } =
          await supabase.auth.getSession();

        if (error) {
          throw new Error(
            "Unable to retrieve the administrator session."
          );
        }

        const token = data?.session?.access_token;

        if (!token) {
          throw new Error(
            "Your session has expired. Please sign in again."
          );
        }

        return token;
      }

      async function requestAudit() {
        if (state.loading) return;

        hideMessage();
        setLoading(true);

        try {
          const token = await getAccessToken();

          const response = await fetch(
            `${PROJECT_URL}/functions/v1/${FUNCTION_NAME}`,
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${token}`,
                "Content-Type": "application/json",
                ...(apiKey ? { "apikey": apiKey } : {})
              },
              body: JSON.stringify({
                limit: PAGE_SIZE,
                offset: state.offset
              }),
              cache: "no-store"
            }
          );

          let result;

          try {
            result = await response.json();
          } catch {
            throw new Error(
              `Audit API returned an invalid response (HTTP ${response.status}).`
            );
          }

          if (!response.ok || result?.success !== true) {
            if (response.status === 401) {
              throw new Error(
                "Authentication failed. Sign in again and retry."
              );
            }

            if (response.status === 403) {
              throw new Error(
                "Your administrator account does not have permission to access payment audits."
              );
            }

            throw new Error(
              result?.error ||
              `Audit request failed (HTTP ${response.status}).`
            );
          }

          if (
            !Array.isArray(result.records) ||
            !result.pagination ||
            !result.summary
          ) {
            throw new Error(
              "The audit API response is missing required data."
            );
          }

          state.records = result.records;
          state.total = Number(result.pagination.total || 0);
          state.hasMore = Boolean(result.pagination.has_more);
          state.limit = Number(result.pagination.limit || PAGE_SIZE);

          renderSummary(result.summary, result.pagination);
          renderRows();

          elements.dashboard.classList.remove("hidden");
          elements.export.disabled = state.records.length === 0;

          showMessage(
            `Audit loaded successfully. ${state.records.length} records on this page; ${state.total} matching records in the 90-day audit window.`,
            "success"
          );

        } catch (error) {
          state.records = [];
          state.total = 0;
          state.hasMore = false;

          elements.dashboard.classList.add("hidden");
          elements.export.disabled = true;

          showMessage(
            error instanceof Error
              ? error.message
              : "Unable to load the payment audit.",
            "error"
          );

        } finally {
          setLoading(false);
          elements.loading.classList.add("hidden");
        }
      }

      function csvCell(value) {
        const text = String(value ?? "");
        return `"${text.replace(/"/g, '""')}"`;
      }

      function exportCsv() {
        if (!state.records.length) {
          showMessage(
            "There are no records on this page to export.",
            "warning"
          );
          return;
        }

        const headers = [
          "Payment ID",
          "Order ID",
          "Order Number",
          "Amount",
          "Currency",
          "Payment Status",
          "Order Payment Status",
          "Order Status",
          "M-Pesa Receipt",
          "Checkout Reference",
          "Created At",
          "Findings"
        ];

        const rows = state.records.map((record) => [
          record.payment_id,
          record.order_id,
          record.order_number,
          record.amount,
          record.currency,
          record.payment_status,
          record.order_payment_status,
          record.order_status,
          record.transaction_reference,
          record.external_reference,
          record.created_at,
          (record.findings || []).map((finding) =>
            `${finding.severity}: ${finding.code} - ${finding.description}`
          ).join(" | ")
        ]);

        const csv = [
          headers.map(csvCell).join(","),
          ...rows.map((row) => row.map(csvCell).join(","))
        ].join("\r\n");

        const blob = new Blob(
          ["\uFEFF", csv],
          { type: "text/csv;charset=utf-8;" }
        );

        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");

        anchor.href = url;
        anchor.download =
          `mei-one-mpesa-audit-page-${Math.floor(state.offset / PAGE_SIZE) + 1}.csv`;

        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();

        URL.revokeObjectURL(url);
      }

      function clearFilters() {
        elements.search.value = "";
        elements.status.value = "";
        elements.severity.value = "";
        renderRows();
      }

      elements.refresh.addEventListener("click", () => {
        requestAudit();
      });

      elements.export.addEventListener("click", exportCsv);

      elements.previous.addEventListener("click", () => {
        if (state.offset <= 0 || state.loading) return;

        state.offset = Math.max(0, state.offset - PAGE_SIZE);
        requestAudit();
      });

      elements.next.addEventListener("click", () => {
        if (!state.hasMore || state.loading) return;

        state.offset += PAGE_SIZE;
        requestAudit();
      });

      elements.search.addEventListener("input", renderRows);
      elements.status.addEventListener("change", renderRows);
      elements.severity.addEventListener("change", renderRows);

      $("clearBtn").addEventListener("click", clearFilters);

      // Respond to session termination without exposing stale audit data.
      if (supabase?.auth?.onAuthStateChange) {
        supabase.auth.onAuthStateChange((event) => {
          if (event === "SIGNED_OUT") {
            state.records = [];
            state.total = 0;
            state.hasMore = false;

            elements.dashboard.classList.add("hidden");
            elements.export.disabled = true;

            showMessage(
              "You have signed out. Sign in again to access the audit dashboard.",
              "warning"
            );
          }
        });
      }

      // Initialize the dashboard.
      requestAudit();
    })();
  </script>
</body>
</html>
