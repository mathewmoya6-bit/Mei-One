
/* =========================================================
   MEI ONE MARKETPLACE
   Seller Order Detail & Fulfilment
   File: public/js/seller-order-detail.js

   Security:
   - Requires an authenticated seller.
   - Loads only orders belonging to the seller's shops.
   - Uses Supabase RLS for data access.
   - Uses a server-side RPC for status changes.
   - Never updates order status directly from the browser.
   ========================================================= */

(function () {
  "use strict";

  const client =
    window.MEI_SUPABASE ||
    window.supabaseClient ||
    window.MEISupabase;

  const $ = (id) => document.getElementById(id);

  const state = {
    user: null,
    shops: [],
    order: null,
    items: [],
    events: [],
    saving: false
  };

  const STATUS_LABELS = {
    pending: "Pending",
    confirmed: "Confirmed",
    processing: "Processing",
    ready: "Ready for dispatch",
    shipped: "Shipped",
    dispatched: "Dispatched",
    out_for_delivery: "Out for delivery",
    delivered: "Delivered",
    completed: "Completed",
    cancelled: "Cancelled",
    refunded: "Refunded"
  };

  const ALLOWED_TRANSITIONS = {
    pending: ["confirmed", "cancelled"],
    confirmed: ["processing", "cancelled"],
    processing: ["ready", "cancelled"],
    ready: ["shipped", "cancelled"],
    shipped: ["delivered"],
    dispatched: ["delivered"],
    out_for_delivery: ["delivered"],
    delivered: [],
    completed: [],
    cancelled: [],
    refunded: []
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

  function money(value, currency) {
    const amount = Number(value || 0);
    const code = currency || "KES";

    try {
      return new Intl.NumberFormat("en-KE", {
        style: "currency",
        currency: code,
        maximumFractionDigits: 2
      }).format(amount);
    } catch (_) {
      return `${code} ${amount.toFixed(2)}`;
    }
  }

  function dateTime(value) {
    if (!value) return "Not available";

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "Not available";
    }

    return date.toLocaleString("en-KE", {
      dateStyle: "medium",
      timeStyle: "short"
    });
  }

  function showNotice(message, type = "info") {
    const element = $("orderNotice");
    if (!element) return;

    element.textContent = message;
    element.className = `notice notice-${type}`;
    element.hidden = false;
  }

  function clearNotice() {
    const element = $("orderNotice");
    if (!element) return;

    element.textContent = "";
    element.hidden = true;
  }

  function showLoading(show) {
    if ($("orderLoading")) {
      $("orderLoading").hidden = !show;
    }

    if ($("orderContent")) {
      $("orderContent").hidden = show;
    }
  }

  function showUnavailable(message) {
    showLoading(false);

    if ($("orderUnavailable")) {
      $("orderUnavailable").hidden = false;
      $("orderUnavailable").textContent = message;
    }
  }

  function getOrderId() {
    const params = new URLSearchParams(window.location.search);

    return (
      params.get("id") ||
      params.get("order_id") ||
      params.get("order")
    );
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] ||
      String(status || "Unknown").replaceAll("_", " ");
  }

  function setText(id, value) {
    const element = $(id);
    if (element) element.textContent = value ?? "—";
  }

  function statusClass(status) {
    return `status-${String(status || "unknown")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")}`;
  }

  async function loadAuthenticatedUser() {
    const { data, error } = await client.auth.getUser();

    if (error) throw error;

    if (!data || !data.user) {
      window.location.href = "signin.html";
      throw new Error("Please sign in to access seller orders.");
    }

    state.user = data.user;
  }

  async function loadSellerShops() {
    const { data, error } = await client
      .from("marketplace_shops")
      .select("id, shop_name, owner_user_id, status")
      .eq("owner_user_id", state.user.id);

    if (error) throw error;

    state.shops = data || [];

    if (!state.shops.length) {
      throw new Error("No seller shop is associated with this account.");
    }
  }

  async function loadOrder(orderId) {
    const shopIds = state.shops.map((shop) => shop.id);

    const { data, error } = await client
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
        created_at,
        updated_at
      `)
      .eq("id", orderId)
      .in("shop_id", shopIds)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      throw new Error(
        "This order could not be found or you do not have permission to view it."
      );
    }

    state.order = data;

    const shop = state.shops.find(
      (item) => item.id === data.shop_id
    );

    if (!shop) {
      throw new Error("You do not own the shop associated with this order.");
    }

    state.order.shop_name = shop.shop_name;
  }

  async function loadOrderItems() {
    const { data, error } = await client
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
      .eq("order_id", state.order.id)
      .order("created_at", { ascending: true });

    if (error) throw error;

    state.items = data || [];
  }

  async function loadCustomerProfile() {
    const customerId = state.order.customer_user_id;

    if (!customerId) return;

    const { data, error } = await client
      .from("profiles")
      .select("id, full_name, phone, email")
      .eq("id", customerId)
      .maybeSingle();

    if (error) {
      // The order's own delivery phone remains available as fallback.
      console.warn("Customer profile could not be loaded:", error.message);
      return;
    }

    state.order.customer_name =
      data?.full_name || "Marketplace customer";

    state.order.profile_phone = data?.phone || "";
  }

  async function loadShipmentFields() {
    /*
      File 11 adds tracking_number and carrier.
      These are intentionally loaded separately so that the
      order page can still display when File 11 is not deployed.
    */

    const { data, error } = await client
      .from("marketplace_orders")
      .select("tracking_number, carrier")
      .eq("id", state.order.id)
      .maybeSingle();

    if (error) {
      console.warn(
        "Shipment fields are not available yet. Apply File 11 first.",
        error.message
      );

      state.order.tracking_number = "";
      state.order.carrier = "";
      state.shipmentFieldsAvailable = false;
      return;
    }

    state.order.tracking_number = data?.tracking_number || "";
    state.order.carrier = data?.carrier || "";
    state.shipmentFieldsAvailable = true;
  }

  async function loadOrderEvents() {
    /*
      The event table is created by File 11.
      Its absence does not prevent the order itself from loading.
    */

    const { data, error } = await client
      .from("marketplace_order_status_events")
      .select(`
        id,
        order_id,
        actor_user_id,
        from_status,
        to_status,
        note,
        created_at
      `)
      .eq("order_id", state.order.id)
      .order("created_at", { ascending: true });

    if (error) {
      console.warn(
        "Order status history is not available yet. Apply File 11.",
        error.message
      );

      state.events = [];
      state.eventsAvailable = false;
      return;
    }

    state.events = data || [];
    state.eventsAvailable = true;
  }

  function renderHeader() {
    const order = state.order;

    setText("detailOrderNumber", order.order_number || order.id);
    setText("detailOrderDate", dateTime(order.created_at));
    setText("detailShopName", order.shop_name);
    setText("detailPaymentStatus", order.payment_status);
    setText("detailCurrency", order.currency || "KES");

    const statusElement = $("detailOrderStatus");

    if (statusElement) {
      statusElement.textContent = statusLabel(order.order_status);
      statusElement.className =
        `status-badge ${statusClass(order.order_status)}`;
    }
  }

  function renderProducts() {
    const container = $("detailProducts");
    if (!container) return;

    if (!state.items.length) {
      container.innerHTML =
        '<p class="muted">No order items were found.</p>';
      setText("detailItemCount", "0 items");
      return;
    }

    const count = state.items.reduce(
      (total, item) => total + Number(item.quantity || 0),
      0
    );

    setText(
      "detailItemCount",
      `${count} item${count === 1 ? "" : "s"}`
    );

    container.innerHTML = state.items.map((item) => `
      <div class="order-product">
        <div class="order-product-info">
          <strong>${escapeHTML(item.product_name)}</strong>
          <span>
            ${Number(item.quantity)} ×
            ${money(item.unit_price, state.order.currency)}
          </span>
        </div>
        <strong>
          ${money(item.line_total, state.order.currency)}
        </strong>
      </div>
    `).join("");
  }

  function renderCustomer() {
    const order = state.order;

    setText(
      "detailCustomerName",
      order.customer_name || "Marketplace customer"
    );

    setText(
      "detailCustomerPhone",
      order.delivery_phone ||
      order.profile_phone ||
      "Not provided"
    );

    setText(
      "detailDeliveryAddress",
      order.delivery_address || "Not provided"
    );

    setText(
      "detailCustomerNotes",
      order.customer_notes || "No additional instructions"
    );
  }

  function renderTotals() {
    const order = state.order;
    const currency = order.currency || "KES";

    setText("detailSubtotal", money(order.subtotal, currency));
    setText("detailDeliveryFee", money(order.delivery_fee, currency));
    setText("detailTotal", money(order.total_amount, currency));
  }

  function renderShipment() {
    const carrier = $("shipmentCarrier");
    const tracking = $("shipmentTracking");

    if (carrier) {
      carrier.value = state.order.carrier || "";
    }

    if (tracking) {
      tracking.value = state.order.tracking_number || "";
    }

    if (!state.order.shipmentFieldsAvailable) {
      showNotice(
        "Shipment tracking fields are not installed yet. Apply File 11 before using tracking updates.",
        "warning"
      );
    }
  }

  function renderTimeline() {
    const container = $("detailTimeline");
    if (!container) return;

    const events = [...state.events];

    if (!events.length) {
      container.innerHTML = `
        <div class="timeline-event">
          <strong>Order created</strong>
          <span>${escapeHTML(dateTime(state.order.created_at))}</span>
          <p>Initial status: ${escapeHTML(
            statusLabel(state.order.order_status)
          )}</p>
        </div>
        <p class="muted">
          Detailed status history becomes available after File 11 is deployed.
        </p>
      `;
      return;
    }

    container.innerHTML = events.map((event) => `
      <div class="timeline-event">
        <strong>
          ${escapeHTML(statusLabel(event.to_status))}
        </strong>
        <span>${escapeHTML(dateTime(event.created_at))}</span>
        <p>
          ${event.from_status
            ? `Previous status: ${escapeHTML(statusLabel(event.from_status))}`
            : "Initial status"}
        </p>
        ${event.note
          ? `<p>${escapeHTML(event.note)}</p>`
          : ""}
      </div>
    `).join("");
  }

  function renderStatusOptions() {
    const select = $("newOrderStatus");
    const button = $("saveOrderStatus");

    if (!select) return;

    const current = state.order.order_status;
    const allowed = ALLOWED_TRANSITIONS[current] || [];

    select.innerHTML = "";

    const currentOption = document.createElement("option");
    currentOption.value = "";
    currentOption.textContent = `Current: ${statusLabel(current)}`;
    select.appendChild(currentOption);

    allowed.forEach((status) => {
      const option = document.createElement("option");
      option.value = status;
      option.textContent = statusLabel(status);

      /*
        The server-side workflow also enforces payment requirements.
        Disable processing and later fulfilment stages for unpaid orders.
      */
      if (
        ["processing", "ready", "shipped", "delivered"].includes(status) &&
        state.order.payment_status !== "paid"
      ) {
        option.disabled = true;
        option.textContent += " — payment required";
      }

      select.appendChild(option);
    });

    if (button) {
      button.disabled = allowed.length === 0;
    }

    if (!allowed.length) {
      select.disabled = true;
    } else {
      select.disabled = false;
    }
  }

  function renderPage() {
    renderHeader();
    renderProducts();
    renderCustomer();
    renderTotals();
    renderShipment();
    renderTimeline();
    renderStatusOptions();

    if ($("orderUnavailable")) {
      $("orderUnavailable").hidden = true;
    }

    if ($("orderContent")) {
      $("orderContent").hidden = false;
    }

    showLoading(false);
  }

  async function saveOrderStatus() {
    if (state.saving) return;

    clearNotice();

    const newStatus = $("newOrderStatus")?.value || "";
    const note = $("sellerOrderNote")?.value?.trim() || "";
    const carrier = $("shipmentCarrier")?.value?.trim() || "";
    const tracking = $("shipmentTracking")?.value?.trim() || "";

    if (!newStatus) {
      showNotice("Select a new order status first.", "warning");
      return;
    }

    const allowed =
      ALLOWED_TRANSITIONS[state.order.order_status] || [];

    if (!allowed.includes(newStatus)) {
      showNotice("That status change is not permitted.", "error");
      return;
    }

    if (
      ["processing", "ready", "shipped", "delivered"].includes(newStatus) &&
      state.order.payment_status !== "paid"
    ) {
      showNotice(
        "This order must be paid before fulfilment can proceed.",
        "warning"
      );
      return;
    }

    if (newStatus === "shipped" && !tracking) {
      showNotice(
        "Enter the shipment tracking number before marking this order as shipped.",
        "warning"
      );
      return;
    }

    if (newStatus === "shipped" && !carrier) {
      showNotice(
        "Enter the delivery carrier before marking this order as shipped.",
        "warning"
      );
      return;
    }

    const confirmed = window.confirm(
      `Change order ${state.order.order_number} from ` +
      `${statusLabel(state.order.order_status)} to ` +
      `${statusLabel(newStatus)}?`
    );

    if (!confirmed) return;

    state.saving = true;

    const button = $("saveOrderStatus");

    if (button) {
      button.disabled = true;
      button.textContent = "Saving...";
    }

    try {
      /*
        This RPC is created by File 11.
        It validates seller ownership and permitted status transitions
        on the server. The browser never updates the order row directly.
      */

      const { data, error } = await client.rpc(
        "mei_seller_update_marketplace_order_status",
        {
          p_order_id: state.order.id,
          p_new_status: newStatus,
          p_note: note || null,
          p_tracking_number: tracking || null,
          p_carrier: carrier || null
        }
      );

      if (error) {
        throw error;
      }

      if (!data || data.success !== true) {
        throw new Error(
          data?.message ||
          "The server did not confirm the order status update."
        );
      }

      showNotice(
        `Order updated successfully: ${statusLabel(newStatus)}.`,
        "success"
      );

      await reloadOrder();

    } catch (error) {
      console.error("Order status update failed:", error);

      const message = String(error.message || "");

      if (
        message.includes("mei_seller_update_marketplace_order_status") ||
        message.includes("Could not find the function")
      ) {
        showNotice(
          "The seller fulfilment workflow is not installed. Apply and verify File 11 in Supabase before changing order statuses.",
          "error"
        );
      } else {
        showNotice(
          message || "The order could not be updated. Please try again.",
          "error"
        );
      }

    } finally {
      state.saving = false;

      if (button) {
        button.disabled = false;
        button.textContent = "Save Status Update";
      }

      renderStatusOptions();
    }
  }

  async function reloadOrder() {
    showLoading(true);

    await loadOrder(state.order.id);
    await Promise.all([
      loadOrderItems(),
      loadCustomerProfile(),
      loadShipmentFields(),
      loadOrderEvents()
    ]);

    renderPage();
  }

  async function initialise() {
    if (!client) {
      showUnavailable(
        "MEI One could not connect to Supabase. Check js/config.js and js/supabase.js."
      );
      return;
    }

    const orderId = getOrderId();

    if (!orderId) {
      showUnavailable(
        "No order ID was provided. Open this page from the seller orders list."
      );
      return;
    }

    showLoading(true);

    try {
      await loadAuthenticatedUser();
      await loadSellerShops();
      await loadOrder(orderId);

      await Promise.all([
        loadOrderItems(),
        loadCustomerProfile(),
        loadShipmentFields(),
        loadOrderEvents()
      ]);

      renderPage();

    } catch (error) {
      console.error("Could not load seller order:", error);

      showUnavailable(
        error.message ||
        "The order could not be loaded. Please sign in and try again."
      );
    }
  }

  function bindEvents() {
    $("saveOrderStatus")?.addEventListener(
      "click",
      saveOrderStatus
    );

    $("refreshOrder")?.addEventListener("click", async () => {
      clearNotice();

      try {
        await reloadOrder();
        showNotice("Order details refreshed.", "success");
      } catch (error) {
        console.error(error);
        showNotice(
          error.message || "Could not refresh this order.",
          "error"
        );
        showLoading(false);
      }
    });
  }

  bindEvents();
  initialise();

})();
