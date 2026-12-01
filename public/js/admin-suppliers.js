```javascript
      .mei-sup-btn{border:0;border-radius:7px;padding:9px 12px;background:#071a2f;color:#fff;font-weight:700;cursor:pointer;font-size:12px}
      .mei-sup-btn.green{background:#07845d}
      .mei-sup-btn.red{background:#a83232}
      .mei-sup-btn.light{background:#e8eef4;color:#18334d}
      .mei-sup-btn:disabled{opacity:.55;cursor:wait}
      .mei-sup-status{display:inline-block;border-radius:20px;padding:4px 9px;background:#edf2f7;color:#344b63;font-size:11px;font-weight:700}
      .mei-sup-empty,.mei-sup-note{padding:15px;border-radius:9px;background:#f3f7fa;color:#526579;font-size:13px}
      .mei-sup-note{border-left:4px solid #07845d;line-height:1.6}
      .mei-sup-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
      .mei-sup-field{display:flex;flex-direction:column;gap:6px;font-size:12px;font-weight:700;color:#526579}
      .mei-sup-field input,.mei-sup-field select,.mei-sup-field textarea{width:100%;box-sizing:border-box;border:1px solid #d5dee8;border-radius:7px;padding:10px;background:#fff;color:#172033;font:inherit}
      .mei-sup-full{grid-column:1/-1}
      .mei-sup-loading{padding:20px;color:#718096}
      @media(max-width:600px){.mei-sup-nav{padding:8px}.mei-sup-nav button{flex:1 1 auto}.mei-sup-card{padding:13px}}
    `;
    document.head.appendChild(style);
  }

  function navMarkup() {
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
