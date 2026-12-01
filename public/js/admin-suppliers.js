```javascript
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
      '<div class="mei-sup-stat"><span>Applications</span><strong>' +
        Number(counts.application_count || 0) + '</strong></div>' +
      '<div class="mei-sup-stat"><span>Supplier connections</span><strong>' +
        Number(counts.account_count || 0) + '</strong></div>' +
      '<div class="mei-sup-stat"><span>Product mappings</span><strong>' +
        Number(counts.mapping_count || 0) + '</strong></div>' +
      '<div class="mei-sup-stat"><span>Pending dispatches</span><strong>' +
        Number(counts.pending_dispatch_count || 0) + '</strong></div>' +
    '</div>' +
    card(
      "Ordering controls",
      "Safety controls for supplier ordering",
      '<div class="mei-sup-note">Supplier ordering remains approval-required. Automatic dispatch is disabled. An administrator must review and approve each dispatch before submission.</div>'
    );
  }

  async function loadOverview() {
    var data = await api("overview");
    return renderOverview(data);
  }

  async function loadApplications() {
    var data = await api("list_applications");
    var rows = Array.isArray(data.applications) ? data.applications : [];

    if (!rows.length) return sectionHeading(
      "Supplier applications",
      "Review businesses applying to become MEI One suppliers."
    ) + empty("No supplier applications found.");

    var html = sectionHeading(
      "Supplier applications",
      "Review and approve or reject supplier applications."
    );

    rows.forEach(function (item) {
      var id = item.id;
      html += card(
        item.business_name || item.company_name || "Supplier application",
        (item.supplier_kind || "Supplier") + " · " +
          (item.email || "No email supplied"),
        '<div class="mei-sup-meta">' +
          "Contact: " + escapeHtml(item.contact_name || "—") + "<br>" +
          "Phone: " + escapeHtml(item.phone || "—") + "<br>" +
          "Location: " + escapeHtml(item.location || item.county || "—") + "<br>" +
          "Submitted: " + escapeHtml(item.created_at || "—") + "<br>" +
          "Status: " + status(item.status || item.application_status) +
        '</div><div class="mei-sup-actions">' +
          button("Approve", "approve-application", id, "green") +
          button("Reject", "reject-application", id, "red") +
        "</div>"
      );
    });

    return html;
  }

  async function loadAccounts() {
    var data = await api("list_accounts");
    var rows = Array.isArray(data.accounts) ? data.accounts : [];

    var html = sectionHeading(
      "Supplier connections",
      "Manage approved suppliers and their secure connection settings."
    );

    html += card(
      "Register supplier connection",
      "Create a supplier account after the supplier has been approved.",
      '<form class="mei-sup-form" data-form="create-account">' +
        field("Display name", "display_name", "text", "", true) +
        selectField("Supplier type", "supplier_kind", [
          ["local", "Kenyan supplier"],
          ["international", "International supplier"],
          ["aliexpress", "AliExpress"]
        ], true) +
        field("Provider code", "provider_code", "text", "", false) +
        selectField("Connection mode", "connection_mode", [
          ["manual", "Manual"],
          ["api", "API"]
        ], true) +
        '<div class="mei-sup-full">' +
          '<button class="mei-sup-btn green" type="submit">Create supplier account</button>' +
        "</div></form>"
    );

    if (!rows.length) {
      html += card(
        "Registered supplier accounts",
        "Review connection and approval status",
        empty("No supplier accounts registered yet.")
      );
      return html;
    }

    rows.forEach(function (item) {
      html += card(
        item.display_name || "Supplier",
        item.provider_code || item.supplier_kind || "Supplier connection",
        '<div class="mei-sup-meta">' +
          "Approval: " + status(item.approval_status) + "<br>" +
          "Connection: " + status(item.connection_status) + "<br>" +
          "Mode: " + escapeHtml(pretty(item.connection_mode)) + "<br>" +
          "Sync interval: " + escapeHtml(item.sync_interval_minutes || 15) +
          " minutes<br>" +
          "Last sync: " + escapeHtml(item.last_sync_at || "Never") +
        '</div><div class="mei-sup-actions">' +
          button("Save credential", "credential", item.id, "green") +
          button("Update account", "update-account", item.id, "light") +
          button("Sync now", "sync-account", item.id) +
        "</div>"
      );
    });

    return html;
  }
