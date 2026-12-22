/**
 * MEI One - Supplier Management
 * File: public/js/admin-suppliers.js
 *
 * Loads inside the existing central admin Marketplace section.
 * Uses the marketplace-supplier-engine Edge Function.
 * Does not access private supplier tables directly.
 */
(function (window, document) {
  "use strict";

  if (window.MEIAdminSuppliersLoaded) return;
  window.MEIAdminSuppliersLoaded = true;

  var admin = window.MEIAdmin;
  if (!admin || typeof admin.render !== "function") {
    console.error("MEI Supplier Management: MEIAdmin was not found.");
    return;
  }

  var originalRender = admin.render;
  var currentBody = null;
  var currentTitle = null;
  var activeTab = "overview";
  var busy = false;

  var client = function () {
    return window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null;
  };

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function pretty(value) {
    return String(value || "—")
      .replace(/_/g, " ")
      .replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  function money(value, currency) {
    var amount = Number(value);
    if (!Number.isFinite(amount)) return "—";
    return (currency || "KES") + " " + amount.toLocaleString();
  }

  function notify(message, error) {
    var old = document.getElementById("meiSupplierNotice");
    if (old) old.remove();

    var notice = document.createElement("div");
    notice.id = "meiSupplierNotice";
    notice.textContent = message;
    notice.style.cssText =
      "position:fixed;right:22px;bottom:22px;z-index:99999;" +
      "max-width:380px;padding:14px 18px;border-radius:10px;" +
      "background:" + (error ? "#8b2525" : "#087c58") + ";" +
      "color:#fff;font:600 14px Arial;box-shadow:0 8px 25px #0003;";
    document.body.appendChild(notice);
    window.setTimeout(function () {
      notice.remove();
    }, 5000);
  }

  async function api(action, payload) {
    var sb = client();
    var pythonReadActions = ["health", "list_supplier_applications", "list_accounts", "list_local_shops", "list_product_mappings", "list_dispatches"];
    if (pythonReadActions.indexOf(action) >= 0) {
      if (!sb || !sb.auth || !sb.auth.getSession) throw new Error("Your administrator session is unavailable. Please sign in again.");
      var sessionResult = await sb.auth.getSession();
      var token = sessionResult && sessionResult.data && sessionResult.data.session && sessionResult.data.session.access_token;
      if (!token) throw new Error("Your administrator session has expired. Please sign in again.");
      var response = await fetch("https://mei-one-backend.onrender.com/api/suppliers/admin/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
        body: JSON.stringify(Object.assign({ action: action }, payload || {}))
      });
      var data = await response.json().catch(function () { return {}; });
      if (!response.ok || data.success === false) throw new Error(data.detail || data.error || "Supplier request failed.");
      return data;
    }
    var pythonMutationActions = ["review_supplier_application", "update_account", "create_account", "save_credential", "create_manual_mapping", "link_product", "provision_approved_local_shops", "approve_dispatch", "reject_dispatch", "sync_account", "submit_approved_dispatch"];
    if (pythonMutationActions.indexOf(action) >= 0) {
      if (!sb || !sb.auth || !sb.auth.getSession) throw new Error("Your administrator session is unavailable. Please sign in again.");
      var mutationSession = await sb.auth.getSession();
      var mutationToken = mutationSession && mutationSession.data && mutationSession.data.session && mutationSession.data.session.access_token;
      if (!mutationToken) throw new Error("Your administrator session has expired. Please sign in again.");
      var mutationResponse = await fetch("https://mei-one-backend.onrender.com/api/suppliers/admin/mutate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + mutationToken },
        body: JSON.stringify(Object.assign({ action: action }, payload || {}))
      });
      var mutationData = await mutationResponse.json().catch(function () { return {}; });
      if (!mutationResponse.ok || mutationData.success === false) throw new Error(mutationData.detail || mutationData.error || "Supplier action failed.");
      return mutationData;
    }
    if (!sb || !sb.functions || !sb.functions.invoke) throw new Error("Supabase client is unavailable. Check the existing admin configuration.");
    var result = await sb.functions.invoke("marketplace-supplier-engine", { body: Object.assign({ action: action }, payload || {}) });
    if (result.error) {
      var message = result.error.message || "Supplier service request failed.";
      if (result.data && result.data.error) message = result.data.error;
      throw new Error(message);
    }
    var legacyData = result.data || {};
    if (legacyData.success === false) throw new Error(legacyData.error || legacyData.message || "The supplier request was not successful.");
    return legacyData;
  }

  function button(label, action, id, style) {
    return '<button type="button" class="mei-sup-btn ' +
      (style || "") + '" data-action="' + escapeHtml(action) +
      '" data-id="' + escapeHtml(id || "") + '">' +
      escapeHtml(label) + "</button>";
  }

  function field(label, name, type, value, required) {
    return '<label class="mei-sup-field">' +
      '<span>' + escapeHtml(label) + '</span>' +
      '<input name="' + escapeHtml(name) + '" type="' +
      escapeHtml(type || "text") + '" value="' +
      escapeHtml(value || "") + '"' +
      (required ? " required" : "") + ">" +
      "</label>";
  }

  function selectField(label, name, options, required) {
    return '<label class="mei-sup-field"><span>' +
      escapeHtml(label) + '</span><select name="' +
      escapeHtml(name) + '"' + (required ? " required" : "") + ">" +
      options.map(function (option) {
        return '<option value="' + escapeHtml(option[0]) + '">' +
          escapeHtml(option[1]) + "</option>";
      }).join("") +
      "</select></label>";
  }

  function status(value) {
    var text = pretty(value);
    return '<span class="mei-sup-status">' + escapeHtml(text) + "</span>";
  }

  function sectionHeading(title, description) {
    return '<div class="mei-sup-heading"><div><h2>' +
      escapeHtml(title) + '</h2><p>' +
      escapeHtml(description || "") + "</p></div></div>";
  }

  function card(title, subtitle, content) {
    return '<section class="mei-sup-card"><div class="mei-sup-card-head">' +
      '<div><h3>' + escapeHtml(title) + '</h3><p>' +
      escapeHtml(subtitle || "") + "</p></div></div>" +
      content + "</section>";
  }

  function installStyles() {
    if (document.getElementById("meiSupplierStyles")) return;

    var style = document.createElement("style");
    style.id = "meiSupplierStyles";
    style.textContent = `
      .mei-sup-wrap{color:var(--text,#172033);font-family:inherit}
      .mei-sup-nav{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 22px;padding:12px;background:#f2f6fa;border-radius:12px}
      .mei-sup-nav button{border:0;border-radius:8px;padding:10px 14px;background:#e4ebf2;color:#19324b;font-weight:700;cursor:pointer}
      .mei-sup-nav button.active{background:#071a2f;color:#00ff88}
      .mei-sup-heading{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:10px 0 18px}
      .mei-sup-heading h2{margin:0 0 5px;font-size:21px}
      .mei-sup-heading p,.mei-sup-card-head p{margin:0;color:#718096;font-size:13px}
            .mei-sup-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-bottom:18px}
      .mei-sup-stat,.mei-sup-card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:17px;margin-bottom:15px}
      .mei-sup-stat span{display:block;color:#718096;font-size:12px;margin-bottom:8px}
      .mei-sup-stat strong{font-size:25px;color:#071a2f}
      .mei-sup-card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}
      .mei-sup-card h3{font-size:16px;margin:0 0 5px;color:#102b49}
      .mei-sup-row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 0;border-top:1px solid #edf1f5}
      .mei-sup-row:first-child{border-top:0}
      .mei-sup-meta{font-size:12px;color:#718096;line-height:1.7}
      .mei-sup-actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:9px}
      .mei-sup-btn{border:0;border-radius:7px;padding:9px 12px;background:#0b2946;color:#fff;font-weight:700;cursor:pointer;font-size:12px}
      .mei-sup-btn.green{background:#07845d}
      .mei-sup-btn.red{background:#a83232}
      .mei-sup-btn.light{background:#e8eef4;color:#17324d}
      .mei-sup-btn:disabled{opacity:.5;cursor:not-allowed}
      .mei-sup-status{display:inline-block;padding:5px 9px;border-radius:20px;background:#edf2f7;color:#344b62;font-size:11px;font-weight:700}
      .mei-sup-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
      .mei-sup-field{display:flex;flex-direction:column;gap:6px;font-size:12px;font-weight:700;color:#43566b}
      .mei-sup-field input,.mei-sup-field select,.mei-sup-field textarea{width:100%;box-sizing:border-box;border:1px solid #d5dee8;border-radius:7px;padding:10px;background:#fff;color:#172033;font:14px inherit}
      .mei-sup-field textarea{min-height:75px}
      .mei-sup-full{grid-column:1/-1}
      .mei-sup-empty{padding:22px;text-align:center;color:#718096;background:#f7f9fb;border-radius:9px;font-size:13px}
      .mei-sup-note{background:#eef6f3;border-left:4px solid #07845d;padding:12px;margin:12px 0;border-radius:5px;font-size:12px;color:#315c4c}
      .mei-sup-warning{background:#fff6e8;border-left:4px solid #d38a16;padding:12px;margin:12px 0;border-radius:5px;font-size:12px;color:#72521d}
      .mei-sup-table-wrap{overflow-x:auto}
      .mei-sup-table{border-collapse:collapse;width:100%;font-size:12px}
      .mei-sup-table th,.mei-sup-table td{text-align:left;padding:11px;border-bottom:1px solid #edf1f5;vertical-align:top}
      .mei-sup-table th{color:#65758a;background:#f7f9fb}
      @media(max-width:600px){.mei-sup-nav{gap:5px}.mei-sup-nav button{padding:9px;font-size:11px}.mei-sup-card{padding:13px}}
    `;
    document.head.appendChild(style);
  }

  function navHtml() {
    var tabs = [
      ["overview", "Overview"],
      ["applications", "Applications"],
      ["accounts", "Supplier connections"],
      ["mappings", "Product mappings"],
      ["dispatches", "Dispatch approvals"]
    ];

    return '<div class="mei-sup-nav">' +
      tabs.map(function (tab) {
        return '<button type="button" data-tab="' + tab[0] +
          '" class="' + (activeTab === tab[0] ? "active" : "") +
          '">' + tab[1] + "</button>";
      }).join("") +
      "</div>";
  }

  function empty(message) {
    return '<div class="mei-sup-empty">' + escapeHtml(message) + "</div>";
  }

  function renderOverview(data) {
    var counts = data || {};
    return sectionHeading(
      "Supplier Management",
      "Manage supplier onboarding, connections, catalogue mappings and order dispatch approvals."
    ) +
      '<div class="mei-sup-grid">' +
      stat("Supplier accounts", counts.total_accounts) +
      stat("Approved suppliers", counts.approved_accounts) +
      stat("Pending applications", counts.pending_applications) +
      stat("Pending dispatches", counts.awaiting_approval_dispatches) +
      stat("Product mappings", counts.total_mappings) +
      "</div>" +
      card("Operating rules", "MEI One supplier controls", `
        <div class="mei-sup-note">
          Supplier ordering requires admin approval. Orders must have verified customer payment before supplier dispatch.
        </div>
        <div class="mei-sup-row"><strong>Supplier coverage</strong><span>Kenyan and international suppliers</span></div>
        <div class="mei-sup-row"><strong>AliExpress</strong><span>Dropshipping</span></div>
        <div class="mei-sup-row"><strong>Kenyan suppliers</strong><span>Conventional and dropshipping</span></div>
        <div class="mei-sup-row"><strong>Automatic sync interval</strong><span>15 minutes (when enabled)</span></div>
        <div class="mei-sup-row"><strong>Revenue model</strong><span>Percentage margin + fixed handling fee</span></div>
      `);
  }

  function stat(label, value) {
    return '<div class="mei-sup-stat"><span>' + escapeHtml(label) +
      '</span><strong>' + escapeHtml(value == null ? "—" : value) +
      "</strong></div>";
  }

  async function loadOverview() {
    var data = await api("health");
    return renderOverview(data);
  }

  async function loadApplications() {
    var data = await api("list_supplier_applications");
    var items = data.applications || [];

    var html = sectionHeading(
      "Supplier applications",
      "Review applications submitted by prospective suppliers."
    );

    if (!items.length) return html + empty("No supplier applications found.");

    html += items.map(function (item) {
      var id = item.id || item.application_id;
      return '<section class="mei-sup-card">' +
        '<div class="mei-sup-card-head"><div><h3>' +
        escapeHtml(item.business_name || item.company_name || item.name || "Supplier application") +
        '</h3><p>' + escapeHtml(item.contact_name || item.contact_person || "") +
        " · " + escapeHtml(item.email || item.phone || "") +
        '</p></div>' + status(item.application_status || item.status) +
        '</div><div class="mei-sup-meta">' +
        "Country: " + escapeHtml(item.country_code || item.country || "—") +
        "<br>Supplier type: " + escapeHtml(pretty(item.supplier_kind || item.supplier_type)) +
        "<br>Submitted: " + escapeHtml(item.created_at || "—") +
        "</div>" +
        '<div class="mei-sup-actions">' +
        button("Approve", "approve-application", id, "green") +
        button("Reject", "reject-application", id, "red") +
        "</div></section>";
    }).join("");

    return html;
  }

  async function loadAccounts() {
    var results = await Promise.all([
      api("list_accounts"),
      api("list_local_shops")
    ]);

    var accounts = results[0].accounts || [];
    var shops = results[1].shops || [];

    var html = sectionHeading(
      "Supplier connections",
      "Create and manage local and external supplier connections."
    );

    html += card("Add supplier connection", "Register a local shop or an external supplier", `
      <form class="mei-sup-form" data-form="create-account">
        ${selectField("Supplier type", "supplier_kind", [
          ["kenyan_supplier", "Kenyan supplier"],
          ["international_supplier", "International supplier"],
          ["local_shop", "Existing MEI One shop"]
        ], true)}
        ${selectField("Connection provider", "provider_code", [
          ["manual", "Manual supplier"],
          ["local_shop", "Local MEI One shop"],
          ["json_feed", "JSON feed"],
          ["aliexpress", "AliExpress"],
          ["custom_api", "Custom API"]
        ], true)}
        ${field("Supplier / connection name", "display_name", "text", "", true)}
        ${field("Country code", "country_code", "text", "KE", true)}
        ${field("Currency code", "currency_code", "text", "KES", true)}
        ${selectField("Connection mode", "connection_mode", [
          ["manual", "Manual"],
          ["api", "API"],
          ["feed", "Feed"],
          ["csv", "CSV"],
          ["webhook", "Webhook"]
        ], true)}
        <label class="mei-sup-field mei-sup-full">
          <span>Existing shop ID (only for an existing MEI One shop)</span>
          <select name="marketplace_shop_id">
            <option value="">Select an approved shop</option>
            ${shops.map(function (shop) {
              return '<option value="' + escapeHtml(shop.id) + '">' +
                escapeHtml(shop.shop_name || shop.business_name || shop.name || shop.id) +
                "</option>";
            }).join("")}
          </select>
        </label>
        <div class="mei-sup-full">
          <button class="mei-sup-btn green" type="submit">Create supplier connection</button>
        </div>
      </form>
      <div class="mei-sup-note">External supplier connections start pending approval. Local shop connections must reference an existing approved MEI One shop.</div>
      <div class="mei-sup-actions">${button("Provision approved local shops", "provision-shops", "", "light")}</div>
    `);
            html += card("Save supplier API credential", "Store credentials securely using Supabase Vault", `
      <form class="mei-sup-form" data-form="save-credential">
        ${field("Supplier account ID", "supplier_account_id", "text", "", true)}
        ${field("Vault secret name", "secret_name", "text", "marketplace_supplier_api_key", true)}
        ${field("Credential / API key", "secret_value", "password", "", true)}
        <div class="mei-sup-full">
          <button class="mei-sup-btn green" type="submit">Save credential securely</button>
        </div>
      </form>
      <div class="mei-sup-warning">Credentials are sent to the secured Edge Function and should never be pasted into public HTML, GitHub code or logs.</div>
    `);

    html += card("Registered supplier accounts", "Review connection and approval status", accounts.length ?
      accounts.map(function (account) {
        var id = account.id || account.supplier_account_id;
        return '<div class="mei-sup-row"><div><strong>' +
          escapeHtml(account.display_name || account.name || "Supplier") +
          '</strong><div class="mei-sup-meta">' +
          escapeHtml(pretty(account.supplier_kind)) + " · " +
          escapeHtml(pretty(account.provider_code)) +
          "<br>Approval: " + escapeHtml(pretty(account.approval_status)) +
          " · Connection: " + escapeHtml(pretty(account.connection_status)) +
          "<br>Sync interval: " + escapeHtml(account.sync_interval_minutes || 15) +
          " minutes</div></div><div class=\"mei-sup-actions\">" +
          button("Approve", "approve-account", id, "green") +
          button("Pause", "pause-account", id, "light") +
          button("Sync now", "sync-account", id) +
          "</div></div>";
      }).join("") : empty("No supplier accounts registered yet."));

    return html;
  }

  async function loadMappings() {
    var data = await api("list_product_mappings");
    var mappings = data.mappings || [];

    var html = sectionHeading(
      "Supplier product mappings",
      "Match supplier catalogue products to the MEI One marketplace catalogue."
    );

    html += card("Create manual supplier mapping", "Add a supplier product for review and linking", `
      <form class="mei-sup-form" data-form="create-mapping">
        ${field("Supplier account ID", "supplier_account_id", "text", "", true)}
        ${field("External product ID", "external_product_id", "text", "", true)}
        ${field("Supplier product title", "source_title", "text", "", true)}
        ${field("Supplier SKU", "supplier_sku", "text", "", false)}
        ${field("External variant ID", "external_variant_id", "text", "", false)}
        ${field("Source URL", "source_url", "url", "", false)}
        ${field("Currency", "source_currency", "text", "KES", false)}
        ${field("Unit price", "source_unit_price", "number", "", false)}
        ${field("Stock quantity", "source_stock_quantity", "number", "", false)}
        <div class="mei-sup-full">
          <button class="mei-sup-btn green" type="submit">Create product mapping</button>
        </div>
      </form>
      <div class="mei-sup-note">Creating a mapping does not automatically publish or link a product to the live catalogue.</div>
    `);

    html += card("Existing mappings", "Review and link supplier products", mappings.length ?
      mappings.map(function (mapping) {
        var id = mapping.id || mapping.mapping_id;
        var supplier = mapping.supplier_account || {};
        var product = mapping.marketplace_product || {};
        return '<div class="mei-sup-row"><div><strong>' +
          escapeHtml(mapping.source_title || mapping.external_product_id || "Supplier product") +
          '</strong><div class="mei-sup-meta">Supplier: ' +
          escapeHtml(supplier.display_name || supplier.name || mapping.supplier_account_id || "—") +
          "<br>External ID: " + escapeHtml(mapping.external_product_id) +
          "<br>Linked MEI product: " + escapeHtml(product.name || product.title || mapping.marketplace_product_id || "Not linked") +
          "<br>Status: " + escapeHtml(pretty(mapping.mapping_status || mapping.status)) +
          "</div></div>" +
          '<div class="mei-sup-actions">' +
          button("Link to MEI product", "link-mapping", id, "green") +
          "</div></div>";
      }).join("") : empty("No supplier product mappings found."));

    return html;
  }

  async function loadDispatches() {
    var data = await api("list_dispatches");
    var dispatches = data.dispatches || [];

    var html = sectionHeading(
      "Dispatch approvals",
      "Approve or reject supplier dispatches. Only paid customer orders can be approved and submitted."
    );

    if (!dispatches.length) {
      return html + empty("No supplier dispatches found.");
    }

    html += dispatches.map(function (dispatch) {
      var id = dispatch.id || dispatch.dispatch_id;
      var order = dispatch.marketplace_order || dispatch.order || {};
      var supplier = dispatch.supplier_account || {};

      var actions = "";
      if (dispatch.dispatch_status === "awaiting_approval") {
        actions += button("Approve dispatch", "approve-dispatch", id, "green");
        actions += button("Reject", "reject-dispatch", id, "red");
      } else if (dispatch.dispatch_status === "approved") {
        actions += button("Submit supplier order", "submit-dispatch", id, "green");
      }

      return '<section class="mei-sup-card">' +
        '<div class="mei-sup-card-head"><div><h3>Dispatch ' +
        escapeHtml(id) + '</h3><p>Order: ' +
        escapeHtml(order.order_number || order.id || dispatch.order_id || "—") +
        '</p></div>' + status(dispatch.dispatch_status) +
        '</div><div class="mei-sup-meta">' +
        "Supplier: " + escapeHtml(supplier.display_name || supplier.name || "—") +
        "<br>Payment status: " + escapeHtml(pretty(order.payment_status || dispatch.payment_status)) +
        "<br>Order status: " + escapeHtml(pretty(order.status)) +
        "<br>Created: " + escapeHtml(dispatch.created_at || "—") +
        "</div><div class=\"mei-sup-actions\">" + actions +
        "</div></section>";
    }).join("");

    return html;
  }

  async function loadTab() {
    if (!currentBody) return;

    installStyles();
    currentBody.innerHTML =
      '<div class="mei-sup-wrap">' + navHtml() +
      '<div class="mei-sup-content">' + empty("Loading supplier information...") +
      "</div></div>";

    var content = currentBody.querySelector(".mei-sup-content");

    try {
      var html;

      if (activeTab === "overview") html = await loadOverview();
                else if (activeTab === "applications") html = await loadApplications();
      else if (activeTab === "accounts") html = await loadAccounts();
      else if (activeTab === "mappings") html = await loadMappings();
      else if (activeTab === "dispatches") html = await loadDispatches();
      else html = empty("Select a supplier management section.");

      content.innerHTML = html;
    } catch (error) {
      content.innerHTML = '<div class="mei-sup-warning">' +
        escapeHtml(error.message || "Could not load supplier information.") +
        '</div><div class="mei-sup-actions">' +
        '<button type="button" class="mei-sup-btn" data-action="refresh">Try again</button>' +
        "</div>";
      console.error("MEI Supplier Management:", error);
    }
  }

  function showSuppliers(body, titleEl) {
    currentBody = body;
    currentTitle = titleEl;
    activeTab = "overview";

    if (currentTitle) currentTitle.textContent = "Supplier Management";

    loadTab();
  }

  function showMarketplace(body, titleEl) {
    currentBody = body;
    currentTitle = titleEl;

    // Always rebuild the original Marketplace workspace first. This also
    // removes any old supplier workspace markup before the nav is inserted.
    originalRender.call(admin, "marketplace", body, titleEl);

    if (titleEl) titleEl.textContent = "Marketplace";
    if (!body) return;

    // Avoid adding a second navigation bar if the original renderer happens
    // to preserve existing body content.
    var existingNav = body.querySelector(":scope > .mei-supplier-nav");
    if (existingNav) existingNav.remove();

    var nav = document.createElement("div");
    nav.className = "mei-supplier-nav";
    nav.setAttribute("role", "group");
    nav.setAttribute("aria-label", "Marketplace administration sections");
    nav.style.cssText =
      "display:flex;gap:9px;flex-wrap:wrap;margin:0 0 16px;";

    var marketplaceButton = document.createElement("button");
    marketplaceButton.type = "button";
    marketplaceButton.textContent = "Marketplace";
    marketplaceButton.setAttribute("aria-current", "page");
    marketplaceButton.style.cssText =
      "padding:10px 15px;border:0;border-radius:8px;background:#071a2f;color:white;font-weight:700;cursor:pointer;";

    var supplierButton = document.createElement("button");
    supplierButton.type = "button";
    supplierButton.textContent = "Supplier Management";
    supplierButton.style.cssText =
      "padding:10px 15px;border:0;border-radius:8px;background:#07845d;color:white;font-weight:700;cursor:pointer;";

    // Explicitly restore Marketplace when its own tab is clicked.
    marketplaceButton.addEventListener("click", function () {
      showMarketplace(body, titleEl);
    });

    supplierButton.addEventListener("click", function () {
      showSuppliers(body, titleEl);
    });

    nav.appendChild(marketplaceButton);
    nav.appendChild(supplierButton);
    body.insertBefore(nav, body.firstChild);
  }

  async function handleAction(action, id, buttonEl) {
    if (busy) return;

    try {
      busy = true;
      if (buttonEl) buttonEl.disabled = true;

      if (action === "refresh") {
        await loadTab();
        return;
      }

      if (action === "provision-shops") {
        var provision = await api("provision_approved_local_shops");
        notify("Approved local shops processed: " +
          (provision.created_count == null ? "Request completed." : provision.created_count));
      }

      if (action === "approve-application" || action === "reject-application") {
        var decision = action === "approve-application" ? "approved" : "rejected";
        var notes = window.prompt("Optional review notes:", "");
        if (notes === null) return;

        await api("review_supplier_application", {
          application_id: id,
          decision: decision,
          review_notes: notes
        });
        notify("Supplier application " + decision + ".");
      }

      if (action === "approve-account") {
        await api("update_account", {
          supplier_account_id: id,
          approval_status: "approved"
        });
        notify("Supplier account approved.");
      }

      if (action === "pause-account") {
        await api("update_account", {
          supplier_account_id: id,
          connection_status: "paused",
          auto_sync_enabled: false
        });
        notify("Supplier connection paused.");
      }

      if (action === "sync-account") {
        await api("sync_account", { supplier_account_id: id });
        notify("Supplier sync request completed.");
      }

      if (action === "link-mapping") {
        var productId = window.prompt("Enter the MEI One marketplace product ID to link:");
        if (!productId) return;

        await api("link_product", {
          mapping_id: id,
          marketplace_product_id: productId.trim()
        });
        notify("Supplier mapping linked.");
      }

      if (action === "approve-dispatch") {
        if (!window.confirm("Approve this supplier dispatch? The customer order must already be paid.")) return;
        await api("approve_dispatch", { dispatch_id: id });
        notify("Dispatch approved. It has not yet been submitted to the supplier.");
      }

      if (action === "reject-dispatch") {
        if (!window.confirm("Reject this supplier dispatch?")) return;
        await api("reject_dispatch", { dispatch_id: id });
        notify("Dispatch rejected.");
      }

      if (action === "submit-dispatch") {
        if (!window.confirm("Submit this approved dispatch to the supplier? Confirm the order and payment details first.")) return;
        await api("submit_approved_dispatch", { dispatch_id: id });
        notify("Supplier submission request completed.");
      }

      await loadTab();
              } catch (error) {
      notify(error.message || "The action failed.", true);
      console.error(error);
    } finally {
      busy = false;
      if (buttonEl) buttonEl.disabled = false;
    }
  }

  function formValues(form) {
    var values = {};
    new FormData(form).forEach(function (value, key) {
      values[key] = typeof value === "string" ? value.trim() : value;
    });
    return values;
  }

  async function handleForm(form) {
    if (busy) return;

    var type = form.getAttribute("data-form");
    var values = formValues(form);

    try {
      busy = true;
      var submit = form.querySelector('[type="submit"]');
      if (submit) {
        submit.disabled = true;
        submit.textContent = "Please wait...";
      }

      if (type === "create-account") {
        if (values.supplier_kind === "local_shop" && !values.marketplace_shop_id) {
          throw new Error("Select an existing approved MEI One shop.");
        }

        if (values.supplier_kind !== "local_shop") {
          delete values.marketplace_shop_id;
        }

        await api("create_account", values);
        notify("Supplier connection created.");
      }

      if (type === "save-credential") {
        await api("save_credential", values);
        form.reset();
        notify("Supplier credential saved securely.");
      }

      if (type === "create-mapping") {
        if (values.source_unit_price === "") delete values.source_unit_price;
        else values.source_unit_price = Number(values.source_unit_price);

        if (values.source_stock_quantity === "") delete values.source_stock_quantity;
        else values.source_stock_quantity = Number(values.source_stock_quantity);

        await api("create_manual_mapping", values);
        notify("Supplier product mapping created. It is not automatically published.");
      }

      await loadTab();
    } catch (error) {
      notify(error.message || "Could not complete the form.", true);
      console.error(error);
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Try again";
      }
    } finally {
      busy = false;
    }
  }

  // Event delegation for supplier workspace controls.
  function attachWorkspaceEvents(body) {
    body.addEventListener("click", function (event) {
      var tab = event.target.closest("[data-tab]");
      if (tab && body.contains(tab)) {
        activeTab = tab.getAttribute("data-tab");
        loadTab();
        return;
      }

      var actionButton = event.target.closest("[data-action]");
      if (actionButton && body.contains(actionButton)) {
        handleAction(
          actionButton.getAttribute("data-action"),
          actionButton.getAttribute("data-id"),
          actionButton
        );
      }
    });

    body.addEventListener("submit", function (event) {
      var form = event.target.closest("form[data-form]");
      if (!form || !body.contains(form)) return;
      event.preventDefault();
      handleForm(form);
    });
  }

  var attachedBodies = new WeakSet();

  // Preserve the original admin renderer for every other admin section.
  admin.render = function (name, body, titleEl) {
    if (name !== "marketplace") {
      return originalRender.apply(this, arguments);
    }

    showMarketplace(body, titleEl);

    if (body && !attachedBodies.has(body)) {
      attachWorkspaceEvents(body);
      attachedBodies.add(body);
    }

    return true;
  };

  console.info("MEI Supplier Management loaded.");
})(window, document);
