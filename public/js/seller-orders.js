
/* ============================================================
   MEI ONE MARKETPLACE
   FILE 13: SELLER ORDERS DASHBOARD
   Save: public/js/seller-orders.js

   Requires:
   - js/config.js
   - js/supabase.js
   - File 11 SQL workflow deployed
   - File 12 seller-orders.html

   Uses the authenticated Supabase client.
   Never place a service-role key in this file.
   ============================================================ */

(() => {
  "use strict";

  const supabase =
    window.MEI_SUPABASE ||
    window.supabaseClient ||
    window.MEISupabase;

  const RPC_NAME = "mei_seller_update_marketplace_order_status";

  const state = {
    user: null,
    shops: [],
    orders: [],
    items: [],
    profiles: {},
    loading: false,
    updating: new Set()
  };

  const $ = (id) => document.getElementById(id);

  const el = {
    total: $("summaryTotal"),
    pending: $("summaryPending"),
    processing: $("summaryProcessing"),
    delivered: $("summaryDelivered"),
    search: $("ordersSearch"),
    filter: $("ordersStatusFilter"),
    refresh: $("refreshOrders"),
    clear: $("clearFilters"),
    notice: $("ordersNotice"),
    loading: $("ordersLoading"),
    list: $("ordersList"),
    empty: $("ordersEmpty")
  };

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    })[char]);
  }

  function money(amount, currency = "KES") {
    const number = Number(amount || 0);

    try {
      return new Intl.NumberFormat("en-KE", {
        style: "currency",
        currency: currency || "KES",
        maximumFractionDigits: 2
      }).format(number);
    } catch {
      return `${currency || "KES"} ${number.toFixed(2)}`;
    }
  }

  function dateTime(value) {
    if (!value) return "Date unavailable";

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "Date unavailable";
    }

    return new Intl.DateTimeFormat("en-KE", {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(date);
  }

  function showNotice(message, type = "info") {
    if (!el.notice) return;

    el.notice.className = `notice show ${type}`;
    el.notice.textContent = message;
  }

  function clearNotice() {
    if (!el.notice) return;

    el.notice.className = "notice";
    el.notice.textContent = "";
  }

  function setLoading(value) {
    state.loading = value;

    if (el.loading) {
      el.loading.hidden = !value;
      el.loading.textContent = value
        ? "Loading your shop orders..."
        : "";
    }

    if (el.refresh) {
      el.refresh.disabled = value;
      el.refresh.textContent = value
        ? "Loading..."
        : "↻ Refresh orders";
    }
  }

  function getItems(orderId) {
    return state.items.filter(
      item => item.order_id === orderId
    );
  }

  function getProfile(userId) {
    return state.profiles[userId] || null;
  }

  function paymentLabel(status) {
    const value = String(status || "unknown").toLowerCase();

    return value.replaceAll("_", " ");
  }

  function statusClass(status) {
    return String(status || "pending")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
  }

  function nextStatuses(order) {
    const status = String(order.order_status || "").toLowerCase();
    const paid = String(order.payment_status || "").toLowerCase() === "paid";

    if (status === "pending") {
      return ["confirmed", "cancelled"];
    }

    if (status === "confirmed") {
      return paid
        ? ["processing", "cancelled"]
        : ["cancelled"];
    }

    if (status === "processing") {
      return paid
        ? ["ready", "cancelled"]
        : ["cancelled"];
    }

    if (status === "ready") {
      return paid
        ? ["shipped", "cancelled"]
        : ["cancelled"];
    }

    if (status === "shipped" && paid) {
      return ["delivered"];
    }

    return [];
  }

  function updateSummary(orders) {
    const count = (statuses) =>
      orders.filter(order =>
        statuses.includes(
          String(order.order_status || "").toLowerCase()
        )
      ).length;

    if (el.total) {
      el.total.textContent = orders.length;
    }

    if (el.pending) {
      el.pending.textContent = count(["pending"]);
    }

    if (el.processing) {
      el.processing.textContent = count([
        "confirmed",
        "processing",
        "ready",
        "shipped",
        "dispatched",
        "out_for_delivery"
      ]);
    }

    if (el.delivered) {
      el.delivered.textContent = count([
        "delivered",
        "completed"
      ]);
    }
  }

  function renderItem(item) {
    const name = escapeHTML(item.product_name || "Product");
    const quantity = Number(item.quantity || 0);
    const unitPrice = money(item.unit_price);
    const lineTotal = money(item.line_total);

    return `
      <div class="item-row">
        <div>
          <div class="item-name">${name}</div>
          <div class="item-meta">
            ${quantity} × ${unitPrice}
          </div>
        </div>
        <div class="item-price">${lineTotal}</div>
      </div>
    `;
  }

  function renderActions(order) {
    const statuses = nextStatuses(order);

    if (!statuses.length) {
      return `
        <span class="subheading">
          No further seller action available
        </span>
      `;
    }

    const options = statuses.map(status => `
      <option value="${escapeHTML(status)}">
        ${escapeHTML(status.replaceAll("_", " "))}
      </option>
    `).join("");

    const isShipment = statuses.includes("shipped");

    return `
      <div class="order-actions">
        <select
          class="field js-next-status"
          aria-label="New status for order ${escapeHTML(order.order_number)}"
          data-order-id="${escapeHTML(order.id)}"
        >
          <option value="">Update status...</option>
          ${options}
        </select>

        ${isShipment ? `
          <div class="tracking-fields">
            <input
              class="field js-tracking"
              type="text"
              maxlength="100"
              placeholder="Tracking number"
              aria-label="Tracking number"
              data-order-id="${escapeHTML(order.id)}"
            >
            <input
              class="field js-carrier"
              type="text"
              maxlength="100"
              placeholder="Carrier"
              aria-label="Delivery carrier"
              data-order-id="${escapeHTML(order.id)}"
            >
          </div>
        ` : ""}

        <button
          class="button button-green js-update-order"
          type="button"
          data-order-id="${escapeHTML(order.id)}"
          ${state.updating.has(order.id) ? "disabled" : ""}
        >
          ${state.updating.has(order.id) ? "Saving..." : "Save update"}
        </button>
      </div>
    `;
  }

  function renderOrder(order) {
    const items = getItems(order.id);
    const profile = getProfile(order.customer_user_id);

    const customerName =
      profile?.full_name ||
      "Customer";

    const shop = state.shops.find(
      item => item.id === order.shop_id
    );

    const shopName = shop?.shop_name || "Your shop";

    const status = String(order.order_status || "pending").toLowerCase();

    const tracking = order.tracking_number
      ? `
        <div>
          <strong>Tracking number</strong>
          ${escapeHTML(order.tracking_number)}
        </div>
      `
      : "";

    const carrier = order.carrier
      ? `
        <div>
          <strong>Carrier</strong>
          ${escapeHTML(order.carrier)}
        </div>
      `
      : "";

    const notes = order.customer_notes
      ? `
        <div style="margin-top:10px">
          <strong>Customer notes</strong>
          ${escapeHTML(order.customer_notes)}
        </div>
      `
      : "";

    const itemMarkup = items.length
      ? items.map(renderItem).join("")
      : `<div class="item-meta">No order items were returned.</div>`;

    return `
      <article class="order-card" data-order-id="${escapeHTML(order.id)}">

        <div class="order-head">
          <div>
            <div class="order-number">
              Order #${escapeHTML(order.order_number)}
            </div>
            <div class="order-date">
              Placed ${escapeHTML(dateTime(order.created_at))}
              · ${escapeHTML(shopName)}
            </div>
          </div>

          <span class="status ${statusClass(status)}">
            ${escapeHTML(status.replaceAll("_", " "))}
          </span>
        </div>

        <div class="order-body">

          <section>
            <div class="section-label">Order items</div>
            <div class="item-list">
              ${itemMarkup}
            </div>
          </section>

          <section>
            <div class="section-label">Customer and delivery</div>

            <div class="delivery-details">
              <strong>${escapeHTML(customerName)}</strong>

              <div>
                ${escapeHTML(order.delivery_phone || "No delivery phone supplied")}
              </div>

              <div style="margin-top:8px">
                ${escapeHTML(order.delivery_address || "No delivery address supplied")}
              </div>

              ${tracking}
              ${carrier}
              ${notes}
            </div>
          </section>

        </div>

        <div class="order-foot">
          <div>
            <div class="order-total">
              Order total
              <strong>
                ${escapeHTML(money(order.total_amount, order.currency))}
              </strong>
            </div>

            <div class="payment">
              Payment: ${escapeHTML(paymentLabel(order.payment_status))}
              · Subtotal: ${escapeHTML(money(order.subtotal, order.currency))}
              · Delivery: ${escapeHTML(money(order.delivery_fee, order.currency))}
            </div>
          </div>

          ${renderActions(order)}
        </div>
      </article>
    `;
  }

  function getFilteredOrders() {
    const search = String(el.search?.value || "")
      .trim()
      .toLowerCase();

    const selectedStatus = String(el.filter?.value || "")
      .toLowerCase();

    return state.orders.filter(order => {
      const profile = getProfile(order.customer_user_id);

      const searchable = [
        order.order_number,
        order.delivery_phone,
        order.delivery_address,
        profile?.full_name
      ].join(" ").toLowerCase();

      const matchesSearch =
        !search || searchable.includes(search);

      const matchesStatus =
        !selectedStatus ||
        String(order.order_status || "").toLowerCase() === selectedStatus;

      return matchesSearch && matchesStatus;
    });
  }

  function render() {
    updateSummary(state.orders);

    const orders = getFilteredOrders();

    if (el.list) {
      el.list.innerHTML = orders.map(renderOrder).join("");
    }

    if (el.empty) {
      el.empty.hidden = orders.length !== 0;
    }

    if (el.list) {
      el.list.hidden = orders.length === 0;
    }
  }

  async function loadShops() {
    const { data, error } = await supabase
      .from("marketplace_shops")
      .select("id, shop_name, status, owner_user_id")
      .eq("owner_user_id", state.user.id);

    if (error) throw error;

    state.shops = data || [];

    if (!state.shops.length) {
      throw new Error(
        "No shop is registered to your account. Register a seller shop first."
      );
    }
  }

  async function loadOrders() {
    const shopIds = state.shops.map(shop => shop.id);

    const { data, error } = await supabase
      .from("marketplace_orders")
      .select(`
        id,
        order_number,
        customer_user_id,
        shop_id,
        order_status,
        subtotal,
        delivery_fee,
        total_amount,
        currency,
        payment_status,
        delivery_address,
        delivery_phone,
        customer_notes,
        tracking_number,
        carrier,
        created_at,
        updated_at
      `)
      .in("shop_id", shopIds)
      .order("created_at", { ascending: false })
      .limit(200);

    if (error) throw error;

    state.orders = data || [];

    await loadOrderItems();
    await loadCustomerProfiles();
  }

  async function loadOrderItems() {
    state.items = [];

    const orderIds = state.orders.map(order => order.id);

    if (!orderIds.length) return;

    const { data, error } = await supabase
      .from("marketplace_order_items")
      .select(`
        id,
        order_id,
        product_id,
        product_name,
        quantity,
        unit_price,
        line_total,
        created_at
      `)
      .in("order_id", orderIds);

    if (error) throw error;

    state.items = data || [];
  }

  async function loadCustomerProfiles() {
    state.profiles = {};

    const customerIds = [
      ...new Set(
        state.orders
          .map(order => order.customer_user_id)
          .filter(Boolean)
      )
    ];

    if (!customerIds.length) return;

    // Profile visibility may be restricted by the existing profile RLS.
    // Order rendering must still work if customer names are unavailable.
    const { data, error } = await supabase
      .from("profiles")
      .select("id, full_name")
      .in("id", customerIds);

    if (error) {
      console.info(
        "Customer profile names are not available under current profile access policies."
      );
      return;
    }

    for (const profile of data || []) {
      state.profiles[profile.id] = profile;
    }
  }

  async function loadDashboard() {
    if (state.loading) return;

    if (!supabase) {
      showNotice(
        "Supabase client is not configured. Check js/config.js and js/supabase.js.",
        "error"
      );
      return;
    }

    setLoading(true);
    clearNotice();

    try {
      const { data: authData, error: authError } =
        await supabase.auth.getUser();

      if (authError) throw authError;

      state.user = authData?.user || null;

      if (!state.user) {
        showNotice(
          "Please sign in to your MEI One seller account.",
          "error"
        );

        window.location.href = "signin.html";
        return;
      }

      await loadShops();
      await loadOrders();

      render();

      showNotice(
        `Loaded ${state.orders.length} order(s) across ${state.shops.length} shop(s).`,
        "success"
      );

    } catch (error) {
      console.error("Seller orders loading failed:", error);

      showNotice(
        error.message || "Unable to load seller orders. Please try again.",
        "error"
      );

    } finally {
      setLoading(false);
    }
  }

  async function updateOrder(orderId) {
    if (!orderId || state.updating.has(orderId)) return;

    const order = state.orders.find(
      item => item.id === orderId
    );

    if (!order) {
      showNotice("Order could not be found. Refresh the page.", "error");
      return;
    }

    const card = el.list?.querySelector(
      `[data-order-id="${CSS.escape(orderId)}"]`
    );

    if (!card) return;

    const statusSelect = card.querySelector(".js-next-status");
    const newStatus = String(statusSelect?.value || "")
      .trim()
      .toLowerCase();

    if (!newStatus) {
      showNotice("Select the new order status first.", "error");
      return;
    }

    if (!nextStatuses(order).includes(newStatus)) {
      showNotice(
        "That status transition is not available for this order.",
        "error"
      );
      return;
    }

    const trackingNumber =
      card.querySelector(".js-tracking")?.value.trim() || null;

    const carrier =
      card.querySelector(".js-carrier")?.value.trim() || null;

    if (newStatus === "shipped" && !trackingNumber) {
      showNotice(
        "Enter the shipment tracking number before marking this order as shipped.",
        "error"
      );
      return;
    }

    if (newStatus === "shipped" && !carrier) {
      showNotice(
        "Enter the delivery carrier before marking this order as shipped.",
        "error"
      );
      return;
    }

    const confirmMessage =
      `Change order ${order.order_number} from ` +
      `${order.order_status} to ${newStatus}?`;

    if (!window.confirm(confirmMessage)) return;

    state.updating.add(orderId);
    render();

    try {
      const { data, error } = await supabase.rpc(RPC_NAME, {
        p_order_id: orderId,
        p_new_status: newStatus,
        p_note: null,
        p_tracking_number: trackingNumber,
        p_carrier: carrier
      });

      if (error) throw error;

      if (!data || data.success !== true) {
        throw new Error(
          data?.message || "The order status update was not confirmed."
        );
      }

      showNotice(
        `Order ${order.order_number} updated to ${newStatus}.`,
        "success"
      );

      await loadOrders();
      render();

    } catch (error) {
      console.error("Order status update failed:", error);

      const message = String(error.message || "");

      if (
        message.includes("Could not find the function") ||
        message.includes("function") && message.includes("does not exist")
      ) {
        showNotice(
          "The seller order workflow is not installed. Deploy File 11 in Supabase before updating orders.",
          "error"
        );
      } else {
        showNotice(
          message || "Order update failed. Please refresh and try again.",
          "error"
        );
      }

    } finally {
      state.updating.delete(orderId);
      render();
    }
  }

  function bindEvents() {
    el.refresh?.addEventListener("click", loadDashboard);

    el.search?.addEventListener("input", render);

    el.filter?.addEventListener("change", render);

    el.clear?.addEventListener("click", () => {
      if (el.search) el.search.value = "";
      if (el.filter) el.filter.value = "";
      render();
    });

    el.list?.addEventListener("click", event => {
      const button = event.target.closest(".js-update-order");

      if (!button) return;

      updateOrder(button.dataset.orderId);
    });
  }

  async function start() {
    bindEvents();
    await loadDashboard();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
