
/* ============================================================
   MEI ONE — ADMIN EXTENSION
   File: js/admin-extra.js

   Load AFTER the inline admin controller.

   Integrates:
   - Services and pricing
   - Provider management
   - Finance and payments
   - Marketplace shops, products and orders
   - Supplier connections through marketplace-supplier-engine

   Security:
   - Uses the signed-in Supabase client.
   - Does not access private supplier tables directly.
   - Does not bypass seller-review RPC authorisation.
   - Does not expose supplier credentials.
   ============================================================ */

(function (window, document) {
  "use strict";

  var sb = null;

  function getSupabase() {
    sb = sb ||
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null;

    return sb;
  }

  var SERVICE_SECTIONS = {
    delivery: "deliver",
    towing: "tow",
    roadside: "roadside",
    accident: "accident",
    auto: "auto",
    marketplace: "market",
    home: "home",
    learn: "learn"
  };

  var PAID = [
    "completed",
    "success",
    "successful",
    "paid",
    "succeeded"
  ];

  var PROVIDER_FILTERS = [
    ["all", "All"],
    ["pending", "Pending"],
    ["approved", "Approved"],
    ["suspended", "Suspended"],
    ["rejected", "Rejected"]
  ];

  function h(tag, cls, value) {
    var node = document.createElement(tag);

    if (cls) node.className = cls;

    if (value !== undefined && value !== null) {
      node.textContent = value;
    }

    return node;
  }

  function btn(label, cls, callback) {
    var button = h(
      "button",
      "btn btn-small " + (cls || ""),
      label
    );

    button.type = "button";

    button.addEventListener("click", function () {
      if (callback) callback(button);
    });

    return button;
  }

  function field(label, node) {
    var wrapper = h("label", "field", label);
    wrapper.appendChild(node);
    return wrapper;
  }

  function num(value) {
    var input = h("input");
    input.type = "number";
    input.min = "0";
    input.step = "any";
    input.value = value == null ? 0 : value;
    return input;
  }

  function chip(label, status) {
    var node = h("span", "chip", label);
    node.dataset.status = String(status || "").toLowerCase();
    return node;
  }

  function kes(value) {
    return "KES " +
      Math.round(Number(value) || 0).toLocaleString("en-KE");
  }

  function when(value) {
    if (!value) return "—";

    var date = new Date(value);

    if (isNaN(date.getTime())) return "—";

    return date.toLocaleString("en-KE", {
      dateStyle: "medium",
      timeStyle: "short"
    });
  }

  function safeText(value) {
    return value === null ||
      value === undefined ||
      value === ""
      ? "—"
      : String(value);
  }

  function toast(message, isError) {
    var node = document.getElementById("toast");

    if (!node) {
      console[isError ? "error" : "log"](
        "MEI Admin:",
        message
      );
      return;
    }

    node.textContent = message;
    node.dataset.type = isError ? "error" : "info";
    node.hidden = false;

    clearTimeout(toast.timer);

    toast.timer = setTimeout(function () {
      node.hidden = true;
    }, 4000);
  }

  function wrap(body) {
    body.replaceChildren();

    var wrapper = h("div");
    wrapper.style.padding = "20px";

    body.appendChild(wrapper);

    return wrapper;
  }

  function message(wrapper, text) {
    wrapper.replaceChildren(
      h("div", "empty-state", text)
    );
  }

  async function rpc(name, args) {
    var client = getSupabase();

    if (!client) {
      throw new Error("Supabase client is unavailable.");
    }

    var result = await client.rpc(name, args || {});

    if (result.error) throw result.error;

    return result.data;
  }

  async function call(name, args, successMessage, reload, button) {
    if (button) button.disabled = true;

    try {
      await rpc(name, args);

      toast(successMessage);

      if (reload) await reload();

    } catch (error) {
      console.error("MEI Admin RPC:", name, error);

      toast(
        error.message || "The operation could not be completed.",
        true
      );

    } finally {
      if (button) button.disabled = false;
    }
  }

  function statCards(items) {
    var grid = h("div", "stat-grid");

    items.forEach(function (item) {
      var card = h("article", "stat-card");

      card.appendChild(h("div", "stat-label", item[0]));
      card.appendChild(h("div", "stat-value", item[1]));

      if (item[2]) {
        card.appendChild(h("div", "stat-note", item[2]));
      }

      grid.appendChild(card);
    });

    return grid;
  }

  /* ============================================================
     SERVICES AND PRICING
  ============================================================ */

  async function loadServices() {
    var client = getSupabase();

    if (!client) {
      throw new Error("Supabase client is unavailable.");
    }

    var result = await client
      .from("services")
      .select("*")
      .order("display_order", { ascending: true });

    if (result.error) throw result.error;

    return result.data || [];
  }

  function serviceCard(service, reload) {
    var card = h("article", "item");
    var top = h("div", "item-top");

    top.appendChild(
      h(
        "div",
        "title",
        (service.icon || "📋") + " " +
        safeText(service.service_name)
      )
    );

    top.appendChild(
      chip(
        service.is_active ? "Active" : "Switched off",
        service.is_active ? "on" : "off"
      )
    );

    card.appendChild(top);

    if (service.description) {
      card.appendChild(
        h("div", "meta", service.description)
      );
    }

    var grid = h("div", "grid-2");
    grid.style.marginTop = "12px";

    var base = num(service.base_price);
    var perKm = num(service.price_per_km);
    grid.appendChild(field("Base price (KES)", base));
    grid.appendChild(field("Price per km (KES)", perKm));
    grid.appendChild(field("Provider service commission", h("div","meta","0% — providers retain 100% of agreed service earnings")));

    card.appendChild(grid);

    var actions = h("div", "actions");

    actions.appendChild(
      btn("Save prices", "", function (button) {
        var values = [
          Number(base.value),
          Number(perKm.value),
          0
        ];

        if (
          values.some(function (value) {
            return !Number.isFinite(value) || value < 0;
          }) ||
          values[2] > 100
        ) {
          toast("Enter valid prices.", true);
          return;
        }

        call(
          "admin_set_service_pricing",
          {
            p_service: service.id,
            p_base: values[0],
            p_per_km: values[1],
            p_commission: 0
          },
          "Prices saved.",
          reload,
          button
        );
      })
    );

    actions.appendChild(
      btn(
        service.is_active ? "Switch off" : "Switch on",
        service.is_active ? "btn-danger" : "btn-outline",
        function (button) {
          if (
            service.is_active &&
            !window.confirm(
              "Switch off " + service.service_name +
              "? Customers will no longer be able to request it."
            )
          ) return;

          call(
            "admin_set_service_active",
            {
              p_service: service.id,
              p_active: !service.is_active
            },
            service.is_active
              ? "Service switched off."
              : "Service switched on.",
            reload,
            button
          );
        }
      )
    );

    card.appendChild(actions);

    return card;
  }

  async function renderServices(body, keyword) {
    var wrapper = wrap(body);

    message(wrapper, "Loading services…");

    try {
      var services = await loadServices();

      var rows = keyword
        ? services.filter(function (service) {
            return (
              String(service.service_code || "") +
              " " +
              String(service.service_name || "")
            ).toLowerCase().indexOf(keyword) !== -1;
          })
        : services;

      wrapper.replaceChildren();

      if (!rows.length) {
        message(
          wrapper,
          keyword
            ? "No matching services found."
            : "No services found."
        );
        return;
      }

      var list = h("div", "list");

      rows.forEach(function (service) {
        list.appendChild(
          serviceCard(service, function () {
            renderServices(body, keyword);
          })
        );
      });

      wrapper.appendChild(list);

      if (keyword) {
        await appendRequests(wrapper, rows);
      }

    } catch (error) {
      console.error("MEI services:", error);

      message(
        wrapper,
        "Could not load services: " + error.message
      );
    }
  }

  async function appendRequests(wrapper, services) {
    var client = getSupabase();

    var ids = services.map(function (service) {
      return service.id;
    });

    if (!ids.length) return;

    var result = await client
      .from("service_requests")
      .select("*")
      .in("service_id", ids)
      .order("created_at", { ascending: false })
      .limit(50);

    wrapper.appendChild(
      h("h3", "", "Recent requests")
    );

    if (result.error) {
      wrapper.appendChild(
        h(
          "div",
          "empty-state",
          "Could not load requests: " + result.error.message
        )
      );
      return;
    }

    var rows = result.data || [];

    if (!rows.length) {
      wrapper.appendChild(
        h("div", "empty-state", "No requests found.")
      );
      return;
    }

    var list = h("div", "list");

    rows.forEach(function (request) {
      var card = h("article", "item");
      var top = h("div", "item-top");

      top.appendChild(
        h(
          "div",
          "title",
          request.title ||
          request.service ||
          request.request_type ||
          "Service request"
        )
      );

      top.appendChild(
        chip(
          safeText(request.status),
          request.status
        )
      );

      card.appendChild(top);

      card.appendChild(
        h(
          "div",
          "meta",
          safeText(
            request.pickup_address || request.pickup
          ) +
          " · " +
          (request.price == null
            ? "No price"
            : kes(request.price)) +
          " · " +
          when(request.created_at)
        )
      );

      list.appendChild(card);
    });

    wrapper.appendChild(list);
  }

  /* ============================================================
     PROVIDERS
  ============================================================ */

  var providerFilter = "all";

  async function renderProviders(body) {
    var wrapper = wrap(body);

    message(wrapper, "Loading providers…");

    try {
      var client = getSupabase();

      if (!client) {
        throw new Error("Supabase client is unavailable.");
      }

      var results = await Promise.all([
        client.from("partners").select("*"),
        client
          .from("partner_services")
          .select("partner_id,service_id,status"),
        loadServices(),
        client
          .from("partner_applications")
          .select("*")
          .in("status", [
            "new",
            "reviewing",
            "docs_requested"
          ])
          .order("created_at", { ascending: false })
      ]);

      results.forEach(function (result, index) {
        if (index !== 3 && result.error) {
          throw result.error;
        }
      });

      var partners = results[0].data || [];
      var links = results[1].data || [];
      var services = results[2];
      var applications = results[3].error
        ? []
        : results[3].data || [];

      partners.sort(function (a, b) {
        return String(b.created_at || "").localeCompare(
          String(a.created_at || "")
        );
      });

      wrapper.replaceChildren();

      var counts = {};

      partners.forEach(function (partner) {
        counts[partner.status] =
          (counts[partner.status] || 0) + 1;
      });

      wrapper.appendChild(
        statCards([
          ["Providers", partners.length],
          ["Approved", counts.approved || 0],
          ["Pending", counts.pending || 0],
          ["Suspended", counts.suspended || 0]
        ])
      );

      if (applications.length) {
        wrapper.appendChild(
          h(
            "h3",
            "",
            "Applications awaiting review (" +
            applications.length +
            ")"
          )
        );

        var appList = h("div", "list");

        applications.forEach(function (application) {
          var card = h("article", "item");
          var top = h("div", "item-top");

          top.appendChild(
            h(
              "div",
              "title",
              safeText(application.full_name) +
              (
                application.business_name
                  ? " (" + application.business_name + ")"
                  : ""
              )
            )
          );

          top.appendChild(
            chip(
              safeText(application.status),
              application.status
            )
          );

          card.appendChild(top);

          card.appendChild(
            h(
              "div",
              "meta",
              [
                application.partner_type,
                application.location,
                application.phone,
                application.email
              ].filter(Boolean).join(" · ")
            )
          );

          if (application.details) {
            card.appendChild(
              h("p", "meta", application.details)
            );
          }

          var actions = h("div", "actions");

          actions.appendChild(
            btn("Approve as provider", "", function (button) {
              if (
                !window.confirm(
                  "Approve this application and create its provider profile?"
                )
              ) return;

              call(
                "admin_approve_application",
                { p_app: application.id },
                "Provider application approved.",
                function () {
                  renderProviders(body);
                },
                button
              );
            })
          );

          card.appendChild(actions);
          appList.appendChild(card);
        });

        wrapper.appendChild(appList);
      }

      var toolbar = h("div", "toolbar");
      var filters = h("div", "filters");

      PROVIDER_FILTERS.forEach(function (filter) {
        var button = h("button", "filter", filter[1]);

        button.type = "button";

        button.setAttribute(
          "aria-pressed",
          providerFilter === filter[0] ? "true" : "false"
        );

        button.addEventListener("click", function () {
          providerFilter = filter[0];
          renderProviders(body);
        });

        filters.appendChild(button);
      });

      toolbar.appendChild(filters);
      wrapper.appendChild(toolbar);

      var rows = partners.filter(function (partner) {
        return providerFilter === "all" ||
          partner.status === providerFilter;
      });

      if (!rows.length) {
        wrapper.appendChild(
          h("div", "empty-state", "No providers in this group.")
        );
        return;
      }

      var list = h("div", "list");

      rows.forEach(function (partner) {
        list.appendChild(
          providerCard(partner, links, services, function () {
            renderProviders(body);
          })
        );
      });

      wrapper.appendChild(list);

    } catch (error) {
      console.error("MEI providers:", error);

      message(
        wrapper,
        "Could not load providers: " + error.message
      );
    }
  }

  function providerCard(partner, links, services, reload) {
    var card = h("article", "item");
    var top = h("div", "item-top");

    var name = partner.business_name ||
      partner.full_name ||
      "Unnamed provider";

    top.appendChild(h("div", "title", name));

    top.appendChild(
      chip(
        safeText(partner.status),
        partner.status
      )
    );

    card.appendChild(top);

    card.appendChild(
      h(
        "div",
        "meta",
        [
          partner.type,
          partner.phone,
          partner.email,
          partner.is_online ? "Online" : "Offline"
        ].filter(Boolean).join(" · ")
      )
    );

    if (partner.status_reason) {
      card.appendChild(
        h("div", "notes", "Reason: " + partner.status_reason)
      );
    }

    var assigned = links.filter(function (link) {
      return link.partner_id === partner.id;
    }).map(function (link) {
      return link.service_id;
    });

    card.appendChild(
      h(
        "div",
        "meta",
        assigned.length
          ? "Assigned services:"
          : "No services assigned yet."
      )
    );

    var serviceActions = h("div", "actions");

    assigned.forEach(function (serviceId) {
      var service = services.find(function (item) {
        return item.id === serviceId;
      });

      if (!service) return;

      serviceActions.appendChild(
        btn(
          (service.icon || "") +
          " " +
          service.service_name +
          "  ×",
          "btn-outline",
          function (button) {
            call(
              "admin_set_partner_service",
              {
                p_partner: partner.id,
                p_service: serviceId,
                p_assigned: false
              },
              "Service removed.",
              reload,
              button
            );
          }
        )
      );
    });

    var available = services.filter(function (service) {
      return assigned.indexOf(service.id) === -1;
    });

    if (available.length) {
      var select = h("select");
      var placeholder = h("option", "", "Add a service…");

      placeholder.value = "";
      select.appendChild(placeholder);

      available.forEach(function (service) {
        var option = h("option", "", service.service_name);
        option.value = service.id;
        select.appendChild(option);
      });

      select.addEventListener("change", function () {
        if (!select.value) return;

        call(
          "admin_set_partner_service",
          {
            p_partner: partner.id,
            p_service: select.value,
            p_assigned: true
          },
          "Service assigned.",
          reload,
          null
        );
      });

      serviceActions.appendChild(select);
    }

    card.appendChild(serviceActions);

    var actions = h("div", "actions");

    if (partner.status !== "approved") {
      actions.appendChild(
        btn(
          partner.status === "suspended"
            ? "Reinstate"
            : "Approve",
          "",
          function (button) {
            call(
              "admin_set_partner_status",
              {
                p_partner: partner.id,
                p_status: "approved",
                p_reason: null
              },
              "Provider approved.",
              reload,
              button
            );
          }
        )
      );
    }

    if (partner.status === "approved") {
      actions.appendChild(
        btn("Suspend", "btn-danger", function (button) {
          var reason = window.prompt(
            "Reason for suspending " + name + "?"
          );

          if (reason === null) return;

          call(
            "admin_set_partner_status",
            {
              p_partner: partner.id,
              p_status: "suspended",
              p_reason: reason.trim() || null
            },
            "Provider suspended.",
            reload,
            button
          );
        })
      );
    }

    if (partner.status === "pending") {
      actions.appendChild(
        btn("Reject", "btn-danger", function (button) {
          var reason = window.prompt(
            "Reason for rejecting " + name + "?"
          );

          if (reason === null) return;

          call(
            "admin_set_partner_status",
            {
              p_partner: partner.id,
              p_status: "rejected",
              p_reason: reason.trim() || null
            },
            "Provider rejected.",
            reload,
            button
          );
        })
      );
    }

    actions.appendChild(
      btn("Delete provider", "btn-danger", function (button) {
        if (
          !window.confirm(
            "Delete " + name +
            "? Their provider profile and service assignments will be removed. " +
            "Their login account will remain. This cannot be undone."
          )
        ) return;

        call(
          "admin_delete_partner",
          { p_partner: partner.id },
          "Provider deleted.",
          reload,
          button
        );
      })
    );

    card.appendChild(actions);

    return card;
  }

  /* ============================================================
     FINANCE AND PAYMENTS

     Uses the verified MEI One payments table columns:
     amount, payment_status, payment_method,
     transaction_reference, external_reference.
  ============================================================ */

  function amountOf(payment) {
    return Number(payment.amount) || 0;
  }

  function statusOf(payment) {
    return String(
      payment.payment_status || ""
    ).toLowerCase();
  }

  async function renderFinance(body) {
    var wrapper = wrap(body);

    message(wrapper, "Loading financial records…");

    try {
      var client = getSupabase();

      var results = await Promise.all([
        client
          .from("payments")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(500),
        client
          .from("provider_setup_payments")
          .select("amount,payment_status,package_code,created_at,paid_at")
          .order("created_at", { ascending: false })
          .limit(500)
      ]);

      if (results[0].error) throw results[0].error;
      if (results[1].error) throw results[1].error;

      var payments = results[0].data || [];
      var setupPayments = results[1].data || [];

      var paid = payments.filter(function (payment) {
        return PAID.indexOf(statusOf(payment)) !== -1;
      });

      var revenue = paid.reduce(function (total, payment) {
        return total + amountOf(payment);
      }, 0);

      var pending = payments
        .filter(function (payment) {
          return statusOf(payment) === "pending";
        })
        .reduce(function (total, payment) {
          return total + amountOf(payment);
        }, 0);

      var failed = payments.filter(function (payment) {
        return [
          "failed",
          "cancelled",
          "refunded"
        ].indexOf(statusOf(payment)) !== -1;
      }).length;

      var setupFeesCollected = setupPayments
        .filter(function (payment) {
          return statusOf(payment) === "paid";
        })
        .reduce(function (total, payment) {
          return total + amountOf(payment);
        }, 0);

      var setupFeesPending = setupPayments
        .filter(function (payment) {
          return ["pending", "processing"].indexOf(statusOf(payment)) !== -1;
        })
        .reduce(function (total, payment) {
          return total + amountOf(payment);
        }, 0);

      wrapper.replaceChildren();

      wrapper.appendChild(
        statCards([
          [
            "Revenue collected",
            kes(revenue),
            paid.length + " successful payments"
          ],
          [
            "Provider setup fees collected",
            kes(setupFeesCollected),
            setupPayments.filter(function (payment) {
              return statusOf(payment) === "paid";
            }).length + " successful one-off fees"
          ],
          [
            "Pending payments",
            kes(pending),
            "Awaiting confirmation"
          ],
          [
            "Failed or refunded",
            failed,
            "Payment records"
          ]
        ])
      );

      var toolbar = h("div", "toolbar");

      toolbar.appendChild(
        h("h3", "", "Latest payments (" + payments.length + ")")
      );
      toolbar.appendChild(
        h("p", "meta", "Provider setup fees pending: " + kes(setupFeesPending))
      );

      toolbar.appendChild(
        btn("Export CSV", "btn-outline", function () {
          exportCsv(payments);
        })
      );

      wrapper.appendChild(toolbar);

      if (!payments.length) {
        wrapper.appendChild(
          h("div", "empty-state", "No payment records found.")
        );
        return;
      }

      var tableWrap = h("div", "table-wrap");
      var table = h("table", "data-table");
      var thead = h("thead");
      var header = h("tr");

      [
        "Date",
        "Reference",
        "Method",
        "Amount",
        "Status"
      ].forEach(function (label) {
        header.appendChild(h("th", "", label));
      });

      thead.appendChild(header);
      table.appendChild(thead);

      var tbody = h("tbody");

      payments.slice(0, 100).forEach(function (payment) {
        var row = h("tr");

        var reference =
          payment.transaction_reference ||
          payment.external_reference ||
          String(payment.id || "").slice(0, 8);

        [
          when(payment.created_at),
          safeText(reference),
          safeText(payment.payment_method),
          kes(amountOf(payment)),
          safeText(payment.payment_status)
        ].forEach(function (value) {
          row.appendChild(h("td", "", value));
        });

        tbody.appendChild(row);
      });

      table.appendChild(tbody);
      tableWrap.appendChild(table);
      wrapper.appendChild(tableWrap);

    } catch (error) {
      console.error("MEI finance:", error);

      message(
        wrapper,
        "Could not load financial records: " + error.message
      );
    }
  }

  function exportCsv(rows) {
    if (!rows.length) {
      toast("There are no records to export.", true);
      return;
    }

    var columns = Object.keys(rows[0]);

    function escapeCsv(value) {
      value = value == null ? "" : String(value);

      if (/^[=+\-@]/.test(value)) {
        value = "'" + value;
      }

      return /[",\n\r]/.test(value)
        ? '"' + value.replace(/"/g, '""') + '"'
        : value;
    }

    var csv = [columns.join(",")].concat(
      rows.map(function (row) {
        return columns.map(function (column) {
          return escapeCsv(row[column]);
        }).join(",");
      })
    ).join("\r\n");

    var blob = new Blob(
      [csv],
      { type: "text/csv;charset=utf-8;" }
    );

    var url = URL.createObjectURL(blob);
    var link = h("a");

    link.href = url;
    link.download =
      "mei-one-payments-" +
      new Date().toISOString().slice(0, 10) +
      ".csv";

    document.body.appendChild(link);
    link.click();
    link.remove();

    URL.revokeObjectURL(url);
  }

  /* ============================================================
     SUPPLIER CONNECTIONS
     Private supplier data is served by the authenticated Python API.
  ============================================================ */

  async function loadSupplierAccounts() {
    var client = getSupabase();
    if (!client || !client.auth || !client.auth.getSession) {
      throw new Error("Administrator session is unavailable.");
    }
    var sessionResult = await client.auth.getSession();
    var token = sessionResult && sessionResult.data && sessionResult.data.session &&
      sessionResult.data.session.access_token;
    if (!token) throw new Error("Administrator session expired. Please sign in again.");

    var response = await fetch("https://mei-one-backend.onrender.com/api/suppliers/admin/action", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token
      },
      body: JSON.stringify({ action: "list_accounts" })
    });
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || data.success === false) {
      throw new Error(data.detail || data.error || "Could not retrieve supplier accounts.");
    }
    return data.accounts || [];
  }

  function renderSupplierConnections(parent, accounts, error, reload) {
    var section = h("section", "item");
    section.style.margin = "18px 0";

    var heading = h("div", "item-top");

    heading.appendChild(
      h("div", "title", "Supplier connections")
    );

    heading.appendChild(
      btn("Refresh suppliers", "btn-outline", function (button) {
        button.disabled = true;

        Promise.resolve(reload()).finally(function () {
          button.disabled = false;
        });
      })
    );

    section.appendChild(heading);

    if (error) {
      section.appendChild(
        h(
          "div",
          "empty-state",
          "Supplier connections could not load: " + error
        )
      );

      parent.appendChild(section);
      return;
    }

    var active = accounts.filter(function (account) {
      return String(account.connection_status || "").toLowerCase() === "active";
    }).length;

    var pending = accounts.filter(function (account) {
      return String(account.connection_status || "").toLowerCase() === "pending";
    }).length;

    var approved = accounts.filter(function (account) {
      return String(account.approval_status || "").toLowerCase() === "approved";
    }).length;

    section.appendChild(
      statCards([
        ["Registered suppliers", accounts.length],
        ["Active connections", active],
        ["Pending connections", pending],
        ["Approved suppliers", approved]
      ])
    );

    if (!accounts.length) {
      section.appendChild(
        h("div", "empty-state", "No supplier accounts registered yet.")
      );

      parent.appendChild(section);
      return;
    }

    var list = h("div", "list");

    accounts.forEach(function (account) {
      var card = h("article", "item");
      var top = h("div", "item-top");

      top.appendChild(
        h("div", "title", safeText(account.display_name))
      );

      top.appendChild(
        chip(
          safeText(account.connection_status),
          account.connection_status
        )
      );

      card.appendChild(top);

      card.appendChild(
        h(
          "div",
          "meta",
          [
            safeText(account.supplier_kind),
            safeText(account.provider_code),
            "Approval: " + safeText(account.approval_status),
            "Mode: " + safeText(account.connection_mode)
          ].join(" · ")
        )
      );

      card.appendChild(
        h(
          "div",
          "meta",
          "Sync interval: " +
          safeText(account.sync_interval_minutes) +
          " minutes · Last sync: " +
          when(account.last_synced_at)
        )
      );

      if (account.last_error) {
        card.appendChild(
          h(
            "div",
            "notes",
            "Last sync error: " + account.last_error
          )
        );
      }

      list.appendChild(card);
    });

    section.appendChild(list);
    parent.appendChild(section);
  }

  /* ============================================================
     MARKETPLACE SELLER REVIEW

     Review must be performed by the authorised database RPC.
     No direct-table fallback is permitted.
  ============================================================ */

  async function reviewMarketplaceShop(shop, status, reason, button) {
    if (button) button.disabled = true;
    try {
      if (!shop || !shop.id) throw new Error("The seller shop record is invalid.");
      if (["needs_correction", "rejected", "suspended"].indexOf(status) === -1) {
        throw new Error("Invalid seller review status.");
      }
      await rpc("admin_review_marketplace_shop", {
        p_shop_id: shop.id, p_status: status, p_reason: reason || null
      });
      toast(status === "needs_correction"
        ? "Correction request sent to the shop owner."
        : status === "rejected" ? "Shop application rejected." : "Shop suspended.");
      return true;
    } catch (error) {
      console.error("MEI seller review:", error);
      toast("Seller review failed: " + error.message, true);
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function requestShopSetupPayment(shop, button) {
    if (button) button.disabled = true;
    try {
      if (!shop || !shop.id) throw new Error("The seller shop record is invalid.");
      var client = getSupabase();
      if (!client || !client.auth) throw new Error("MEI One sign-in is unavailable.");
      var sessionResult = await client.auth.getSession();
      if (sessionResult.error || !sessionResult.data || !sessionResult.data.session || !sessionResult.data.session.access_token) {
        throw new Error("Your administrator session has expired. Sign in again before initiating payment.");
      }
      var response = await fetch("https://mei-one-backend.onrender.com/api/shops/setup-payment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + sessionResult.data.session.access_token
        },
        body: JSON.stringify({ shop_id: shop.id })
      });
      var result = await response.json().catch(function () { return {}; });
      if (!response.ok || !result || result.success !== true) {
        throw new Error(result.detail || result.message || result.error || "Could not send the M-Pesa prompt.");
      }
      toast("STK prompt sent: " + kes(result.amount) + " to " + result.phone + ". Shop approval will follow verified payment.");
      return true;
    } catch (error) {
      console.error("MEI shop setup payment:", error);
      toast("Could not initiate shop setup payment: " + (error.message || "Unknown error"), true);
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  /* ============================================================
     MARKETPLACE
  ============================================================ */

  var marketplaceTab = "shops";
  var marketplaceSearch = "";

  function marketplaceToolbar(parent, reload) {
    var toolbar = h("div", "toolbar");
    var tabs = h("div", "filters");

    [
      ["shops", "Seller shops"],
      ["products", "Products"],
      ["orders", "Orders"]
    ].forEach(function (item) {
      var button = h("button", "filter", item[1]);

      button.type = "button";

      button.setAttribute(
        "aria-pressed",
        marketplaceTab === item[0] ? "true" : "false"
      );

      button.addEventListener("click", function () {
        marketplaceTab = item[0];
        reload();
      });

      tabs.appendChild(button);
    });

    toolbar.appendChild(tabs);

    toolbar.appendChild(
      btn("Refresh", "btn-outline", reload)
    );

    parent.appendChild(toolbar);
  }

  async function renderMarketplace(body) {
    var wrapper = wrap(body);

    message(wrapper, "Loading Marketplace data…");

    try {
      var client = getSupabase();

      if (!client) {
        throw new Error("Supabase client is unavailable.");
      }

      var shopResult = await client
        .from("marketplace_shops")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(500);

      if (shopResult.error) throw shopResult.error;

      var shops = shopResult.data || [];
      var adminOwnerIds = new Set();
      var adminOwnersResult = await client
        .from("admin_users")
        .select("user_id,role,is_active")
        .eq("is_active", true)
        .in("role", ["SUPER_ADMIN", "ADMIN"]);
      if (adminOwnersResult.error) throw adminOwnersResult.error;
      (adminOwnersResult.data || []).forEach(function (adminOwner) {
        adminOwnerIds.add(adminOwner.user_id);
      });

      var optional = await Promise.all([
        client
          .from("marketplace_products")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(500),

        client
          .from("marketplace_orders")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(500)
      ]);

      var productsError = optional[0].error;
      var ordersError = optional[1].error;

      var products = productsError
        ? []
        : optional[0].data || [];

      var orders = ordersError
        ? []
        : optional[1].data || [];

      var supplierAccounts = [];
      var supplierError = null;

      try {
        supplierAccounts = await loadSupplierAccounts();
      } catch (error) {
        console.error("MEI supplier connections:", error);
        supplierError = error.message || "Unable to load suppliers.";
      }

      function countStatus(rows, field, value) {
        return rows.filter(function (row) {
          return String(row[field] || "").toLowerCase() === value;
        }).length;
      }

      wrapper.replaceChildren();

      wrapper.appendChild(
        statCards([
          [
            "Seller shops",
            shops.length,
            countStatus(shops, "status", "pending") +
              " awaiting review"
          ],
          [
            "Approved shops",
            countStatus(shops, "status", "approved"),
            "Approved sellers"
          ],
          [
            "Products",
            productsError ? "—" : products.length,
            productsError
              ? "Products view unavailable"
              : countStatus(products, "product_status", "pending") +
                " awaiting review"
          ],
          [
            "Orders",
            ordersError ? "—" : orders.length,
            ordersError
              ? "Orders view unavailable"
              : "Marketplace orders"
          ]
        ])
      );

      renderSupplierConnections(
        wrapper,
        supplierAccounts,
        supplierError,
        function () {
          return renderMarketplace(body);
        }
      );

      marketplaceToolbar(wrapper, function () {
        renderMarketplace(body);
      });

      var search = h("input", "input");

      search.type = "search";
      search.placeholder =
        "Search by shop, product, order number or phone…";

      search.value = marketplaceSearch;
      search.style.margin = "0 0 14px";
      search.style.maxWidth = "520px";

      wrapper.appendChild(search);

      var content = h("div", "list");
      wrapper.appendChild(content);

      function drawRows() {
        content.replaceChildren();

        var query = marketplaceSearch.trim().toLowerCase();

        /* SELLER SHOPS */

        if (marketplaceTab === "shops") {
          var shopRows = shops.filter(function (shop) {
            return !query || [
              shop.shop_name,
              shop.shop_type,
              shop.category,
              shop.phone,
              shop.email,
              shop.county,
              shop.town,
              shop.status,
              shop.business_registration_number
            ].filter(Boolean).join(" ").toLowerCase().includes(query);
          });

          shopRows.forEach(function (shop) {
            var card = h("article", "item");
            var top = h("div", "item-top");

            top.appendChild(
              h("div", "title", safeText(shop.shop_name))
            );

            top.appendChild(
              chip(safeText(shop.status), shop.status)
            );

            card.appendChild(top);

            card.appendChild(
              h(
                "div",
                "meta",
                [
                  shop.shop_type,
                  shop.category,
                  [shop.town, shop.county].filter(Boolean).join(", "),
                  shop.phone,
                  shop.email
                ].filter(Boolean).join(" · ")
              )
            );

            if (shop.description) {
              card.appendChild(
                h("p", "meta", shop.description)
              );
            }

            if (shop.physical_address) {
              card.appendChild(
                h("div", "meta", "Address: " + shop.physical_address)
              );
            }

            if (shop.business_registration_number) {
              card.appendChild(
                h(
                  "div",
                  "meta",
                  "Registration: " + shop.business_registration_number
                )
              );
            }

            if (shop.verification_document_path) {
              card.appendChild(
                h(
                  "div",
                  "meta",
                  "Verification document: " +
                  shop.verification_document_path
                )
              );
            }

            card.appendChild(
              h("div", "meta", "Submitted " + when(shop.created_at))
            );

            if (shop.rejection_reason) {
              card.appendChild(
                h(
                  "div",
                  "notes",
                  "Previous review: " + shop.rejection_reason
                )
              );
            }

            var actions = h("div", "actions");

            if (["pending", "failed_payment"].indexOf(shop.status) !== -1) {
              var kind = (String(shop.shop_type || "") + " " + String(shop.category || "")).toLowerCase();
              var fee = /business|supplier|wholesale|both/.test(kind) ? 2500 : 1000;
              actions.appendChild(
                btn("Request " + kes(fee) + " STK payment", "", function (button) {
                  if (!window.confirm("Send an M-Pesa STK prompt to " + (shop.phone || "the registered shop phone") + " for " + kes(fee) + "? The shop will only be approved after verified payment.")) return;
                  requestShopSetupPayment(shop, button).then(function (success) {
                    if (success) renderMarketplace(body);
                  });
                })
              );
            }
            if (shop.status === "awaiting_payment" && adminOwnerIds.has(shop.owner_user_id)) {
              actions.appendChild(
                btn("Approve admin shop — setup fee exempt", "", function (button) {
                  if (!window.confirm("Approve this administrator-owned shop without a setup fee? This does not record or alter any M-Pesa payment.")) return;
                  call(
                    "admin_approve_marketplace_shop_fee_exempt",
                    { p_shop_id: shop.id },
                    "Administrator-owned shop approved. Setup fee exempt; payment records unchanged.",
                    function () { renderMarketplace(body); },
                    button
                  );
                })
              );
              actions.appendChild(h("div", "notes", "Administrator-owned shop: setup fee exempt. No payment will be recorded or required."));
            } else if (shop.status === "awaiting_payment") {
              actions.appendChild(h("div", "notes", "Awaiting owner M-Pesa payment. The shop remains unpublished until the callback verifies payment."));
            }

            if (["pending", "needs_correction", "failed_payment"].indexOf(shop.status) !== -1) {
              actions.appendChild(
                btn(
                  "Request correction",
                  "btn-danger",
                  function (button) {
                    var reason = window.prompt(
                      "Tell the shop owner what to correct before resubmitting:"
                    );

                    if (reason === null) return;

                    reviewMarketplaceShop(
                      shop,
                      "needs_correction",
                      reason.trim() ||
                        "Please correct the application details and resubmit for review.",
                      button
                    ).then(function (success) {
                      if (success) renderMarketplace(body);
                    });
                  }
                )
              );
            }

            if (shop.status === "approved") {
              actions.appendChild(
                btn(
                  "Suspend shop",
                  "btn-danger",
                  function (button) {
                    if (
                      !window.confirm(
                        "Suspend this shop? The seller should no longer be able to trade."
                      )
                    ) return;

                    reviewMarketplaceShop(
                      shop,
                      "suspended",
                      "Suspended by Marketplace administrator.",
                      button
                    ).then(function (success) {
                      if (success) renderMarketplace(body);
                    });
                  }
                )
              );
            }

            card.appendChild(actions);
            content.appendChild(card);
          });
        }

        /* PRODUCTS */

        else if (marketplaceTab === "products") {
          if (productsError) {
            content.appendChild(
              h(
                "div",
                "empty-state",
                "Products could not be loaded: " +
                productsError.message
              )
            );
            return;
          }

          var productRows = products.filter(function (product) {
            return !query || [
              product.product_name,
              product.category,
              product.sku,
              product.product_status
            ].join(" ").toLowerCase().includes(query);
          });

          var meiOneStore = shops.find(function (shop) {
            return shop.id === "09b9f848-0c7d-465f-b6c1-7cb4d16ccee6";
          });

          if (meiOneStore && meiOneStore.status === "approved") {
            var supplierPricingPanel = h("article", "item");
            supplierPricingPanel.appendChild(
              h("div", "title", "MEI One Store — supplier fulfilment pricing")
            );
            supplierPricingPanel.appendChild(
              h("div", "meta", "Apply the 10% retail markup to active products with a supplier reference price. Supplier fulfilment is enabled; delivery is handled by the supplier and no MEI delivery fee is added. Products without a supplier price remain unavailable.")
            );
            supplierPricingPanel.appendChild(
              btn("Apply 10% markup and enable ordinary checkout", "", function (button) {
                if (!window.confirm(
                  "Apply a 10% markup to every active MEI One Store product with a supplier reference price, enable supplier fulfilment/backorders, and leave unpriced products unavailable?"
                )) return;

                call(
                  "admin_apply_supplier_markup",
                  {
                    p_shop_id: meiOneStore.id,
                    p_markup_percent: 10
                  },
                  "10% supplier markup applied. Supplier delivery remains the supplier's responsibility.",
                  function () {
                    renderMarketplace(body);
                  },
                  button
                );
              })
            );
            content.appendChild(supplierPricingPanel);
          }

          productRows.forEach(function (product) {
            var shop = shops.find(function (item) {
              return item.id === product.shop_id;
            });

            var card = h("article", "item");
            var top = h("div", "item-top");

            top.appendChild(
              h("div", "title", safeText(product.product_name))
            );

            top.appendChild(
              chip(
                safeText(product.product_status),
                product.product_status
              )
            );

            card.appendChild(top);

            card.appendChild(
              h(
                "div",
                "meta",
                (shop ? shop.shop_name : "Unknown shop") +
                " · " +
                safeText(product.category) +
                " · SKU " +
                safeText(product.sku)
              )
            );

            card.appendChild(
              h(
                "div",
                "meta",
                kes(product.retail_price) +
                " · Stock: " +
                safeText(product.stock_quantity) +
                " · Added " +
                when(product.created_at)
              )
            );

            var actions = h("div", "actions");

            if (product.product_status !== "active") {
              actions.appendChild(
                btn("Approve & publish", "", function (button) {
                  if (
                    !window.confirm(
                      "Approve and publish " +
                      product.product_name + "?"
                    )
                  ) return;

                  call(
                    "admin_review_marketplace_product",
                    {
                      p_product_id: product.id,
                      p_status: "active"
                    },
                    "Product published.",
                    function () {
                      renderMarketplace(body);
                    },
                    button
                  );
                })
              );
            }

            if (product.product_status === "active") {
              actions.appendChild(
                btn("Unpublish", "btn-danger", function (button) {
                  if (!window.confirm("Unpublish this product?")) return;

                  call(
                    "admin_review_marketplace_product",
                    {
                      p_product_id: product.id,
                      p_status: "draft"
                    },
                    "Product unpublished.",
                    function () {
                      renderMarketplace(body);
                    },
                    button
                  );
                })
              );
            }

            card.appendChild(actions);
            content.appendChild(card);
          });
        }

        /* ORDERS */

        else {
          if (ordersError) {
            content.appendChild(
              h(
                "div",
                "empty-state",
                "Orders could not be loaded: " +
                ordersError.message
              )
            );
            return;
          }

          var orderRows = orders.filter(function (order) {
            return !query || [
              order.order_number,
              order.order_status,
              order.payment_status,
              order.delivery_phone,
              order.delivery_address
            ].join(" ").toLowerCase().includes(query);
          });

          orderRows.forEach(function (order) {
            var shop = shops.find(function (item) {
              return item.id === order.shop_id;
            });

            var card = h("article", "item");
            var top = h("div", "item-top");

            top.appendChild(
              h(
                "div",
                "title",
                "Order #" + safeText(order.order_number)
              )
            );

            top.appendChild(
              chip(
                safeText(order.order_status),
                order.order_status
              )
            );

            card.appendChild(top);

            card.appendChild(
              h(
                "div",
                "meta",
                (shop ? shop.shop_name : "Shop unavailable") +
                " · " +
                when(order.created_at)
              )
            );

            card.appendChild(
              h(
                "div",
                "meta",
                kes(order.total_amount) +
                " · Payment: " +
                safeText(order.payment_status) +
                " · " +
                safeText(order.delivery_phone)
              )
            );

            if (order.delivery_address) {
              card.appendChild(
                h("div", "meta", order.delivery_address)
              );
            }

            content.appendChild(card);
          });
        }

        if (!content.children.length) {
          content.appendChild(
            h(
              "div",
              "empty-state",
              "No matching " + marketplaceTab + " found."
            )
          );
        }
      }

      search.addEventListener("input", function () {
        marketplaceSearch = search.value;
        drawRows();
      });

      drawRows();

    } catch (error) {
      console.error("MEI Marketplace admin:", error);

      message(
        wrapper,
        "Marketplace could not load: " + error.message
      );
    }
  }

  /* ============================================================
     ADMIN CONTROLLER INTEGRATION

     Extend the existing object instead of replacing it.
     Keep any methods registered by other admin scripts.
  ============================================================ */

  var admin = window.MEIAdmin || {};

  var previousRender =
    typeof admin.render === "function"
      ? admin.render
      : null;

  admin.render = function (name, body, titleEl) {
    if (!getSupabase()) return false;

    var titles = {
      services: "Services and prices",
      providers: "Service providers",
      finance: "Financial management",
      payments: "Financial management",
      marketplace: "Marketplace management"
    };

    if (name === "marketplace") {
      titleEl.textContent = titles.marketplace;
      renderMarketplace(body);
      return true;
    }

    if (name === "services") {
      titleEl.textContent = titles.services;
      renderServices(body, null);
      return true;
    }

    if (name === "providers") {
      titleEl.textContent = titles.providers;
      renderProviders(body);
      return true;
    }

    if (name === "finance" || name === "payments") {
      titleEl.textContent = titles[name];
      renderFinance(body);
      return true;
    }

    if (SERVICE_SECTIONS[name]) {
      titleEl.textContent =
        titleEl.textContent || name;

      renderServices(
        body,
        SERVICE_SECTIONS[name]
      );

      return true;
    }

    if (previousRender) {
      return previousRender.apply(this, arguments);
    }

    return false;
  };

  window.MEIAdmin = admin;

  console.info("MEI One admin extension loaded.");

})(window, document);
