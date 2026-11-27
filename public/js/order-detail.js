
/* =========================================================
   MEI ONE MARKETPLACE
   Customer Order Details, Tracking & Timeline

   File: public/js/order-detail.js

   Features:
   - Authenticated customer access
   - Loads only the customer's own order
   - Loads order items and shop details
   - Displays payment and delivery information
   - Displays tracking information when available
   - Displays order status history when available
   - Refreshes order information
   - No direct order/payment mutations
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
    order: null,
    items: [],
    shop: null,
    events: [],
    trackingAvailable: false,
    historyAvailable: false,
    loading: false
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

  function statusLabel(status) {
    return STATUS_LABELS[status] ||
      String(status || "Unknown").replaceAll("_", " ");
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

  function setText(id, value) {
    const element = $(id);
    if (element) element.textContent = value ?? "—";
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
    }

    setText("orderUnavailableMessage", message);
  }

  function getOrderId() {
    const params = new URLSearchParams(window.location.search);

    return (
      params.get("id") ||
      params.get("order_id") ||
      params.get("order")
    );
  }

  function statusClass(status) {
    return `status-${String(status || "unknown")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")}`;
  }

  async function authenticateCustomer() {
    const { data, error } = await client.auth.getUser();

    if (error) throw error;

    if (!data?.user) {
      const next = encodeURIComponent(
        window.location.pathname + window.location.search
      );

      window.location.href = `signin.html?next=${next}`;
      throw new Error("Please sign in to view your order.");
    }

    state.user = data.user;
  }

  async function loadOrder(orderId) {
    /*
      RLS on marketplace_orders must restrict customers
      to their own orders.

      The explicit customer_user_id filter adds another
      layer of protection.
    */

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
      .eq("customer_user_id", state.user.id)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      throw new Error(
        "This order was not found in your account or you do not have permission to view it."
      );
    }

    state.order = data;
  }

  async function loadShop() {
    if (!state.order.shop_id) return;

    const { data, error } = await client
      .from("marketplace_shops")
      .select("id, shop_name, status")
      .eq("id", state.order.shop_id)
      .maybeSingle();

    if (error) {
      console.warn("Shop details unavailable:", error.message);
      state.shop = null;
      return;
    }

    state.shop = data || null;
  }

  async function loadOrderItems() {
    /*
      The marketplace_order_items SELECT policy must
      allow customers to read items belonging to their
      own orders.
    */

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

  async function loadTracking() {
    /*
      tracking_number and carrier are added by File 11.
      The customer page remains usable before that
      migration is installed.
    */

    const { data, error } = await client
      .from("marketplace_orders")
      .select("tracking_number, carrier")
      .eq("id", state.order.id)
      .eq("customer_user_id", state.user.id)
      .maybeSingle();

    if (error) {
      console.warn(
        "Tracking columns are not available yet. Apply File 11.",
        error.message
      );

      state.order.tracking_number = "";
      state.order.carrier = "";
      state.trackingAvailable = false;
      return;
    }

    state.order.tracking_number = data?.tracking_number || "";
    state.order.carrier = data?.carrier || "";
    state.trackingAvailable = true;
  }

  async function loadTimeline() {
    /*
      This table is created by File 11.
      Its absence must not prevent customers from
      viewing their order and purchased items.
    */

    const { data, error } = await client
      .from("marketplace_order_status_events")
      .select(`
        id,
        order_id,
        from_status,
        to_status,
        note,
        created_at
      `)
      .eq("order_id", state.order.id)
      .order("created_at", { ascending: true });

    if (error) {
      console.warn(
        "Detailed order history is not available yet. Apply File 11.",
        error.message
      );

      state.events = [];
      state.historyAvailable = false;
      return;
    }

    state.events = data || [];
    state.historyAvailable = true;
  }

  function renderHeader() {
    const order = state.order;

    setText(
      "detailOrderNumber",
      order.order_number || order.id
    );

    setText(
      "detailOrderDate",
      dateTime(order.created_at)
    );

    setText(
      "detailShopName",
      state.shop?.shop_name || "MEI One Marketplace seller"
    );

    setText(
      "detailPaymentStatus",
      String(order.payment_status || "unknown").toUpperCase()
    );

    setText(
      "detailCurrency",
      order.currency || "KES"
    );

    const status = $("detailOrderStatus");

    if (status) {
      status.textContent = statusLabel(order.order_status);
      status.className =
        `status-badge ${statusClass(order.order_status)}`;
    }
  }

  function renderProducts() {
    const container = $("detailProducts");
    if (!container) return;

    if (!state.items.length) {
      container.innerHTML =
        '<p class="empty-state">No items were found for this order.</p>';

      setText("detailItemCount", "0 items");
      return;
    }

    const totalQuantity = state.items.reduce(
      (sum, item) => sum + Number(item.quantity || 0),
      0
    );

    setText(
      "detailItemCount",
      `${totalQuantity} item${totalQuantity === 1 ? "" : "s"}`
    );

    container.innerHTML = state.items.map((item) => `
      <div class="order-product">
        <div class="product-info">
          <strong>${escapeHTML(item.product_name)}</strong>
          <span>
            Quantity: ${Number(item.quantity)}
            · ${money(item.unit_price, state.order.currency)} each
          </span>
        </div>

        <strong class="product-price">
          ${money(item.line_total, state.order.currency)}
        </strong>
      </div>
    `).join("");
  }

  function renderDelivery() {
    const order = state.order;

    setText(
      "detailCustomerName",
      state.user.user_metadata?.full_name ||
      state.user.user_metadata?.name ||
      state.user.email ||
      "Customer"
    );

    setText(
      "detailCustomerPhone",
      order.delivery_phone || "Not provided"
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

    setText(
      "detailSubtotal",
      money(order.subtotal, currency)
    );

    setText(
      "detailDeliveryFee",
      money(order.delivery_fee, currency)
    );

    setText(
      "detailTotal",
      money(order.total_amount, currency)
    );
  }

  function renderTracking() {
    const order = state.order;

    const carrier = order.carrier || "";
    const tracking = order.tracking_number || "";

    setText(
      "detailCarrier",
      carrier || (
        ["shipped", "dispatched", "out_for_delivery", "delivered"]
          .includes(order.order_status)
          ? "Carrier information not recorded"
          : "Awaiting shipment information"
      )
    );

    setText(
      "detailTrackingNumber",
      tracking || "Not yet available"
    );

    if (!state.trackingAvailable) {
      showNotice(
        "Shipment tracking is not installed yet. The order details are available, but tracking information will appear after the marketplace tracking workflow is deployed.",
        "warning"
      );
    }
  }

  function renderTimeline() {
    const container = $("detailTimeline");
    if (!container) return;

    if (!state.events.length) {
      container.innerHTML = `
        <div class="timeline-event">
          <strong>Order placed</strong>
          <span>${escapeHTML(dateTime(state.order.created_at))}</span>
          <p>
            Current status:
            ${escapeHTML(statusLabel(state.order.order_status))}
          </p>
        </div>

        <p class="empty-state">
          Detailed order updates will appear here when the seller
          or fulfilment team records progress.
        </p>
      `;

      return;
    }

    container.innerHTML = state.events.map((event) => `
      <div class="timeline-event">
        <strong>
          ${escapeHTML(statusLabel(event.to_status))}
        </strong>

        <span>${escapeHTML(dateTime(event.created_at))}</span>

        <p>
          ${event.from_status
            ? `Previous status: ${escapeHTML(statusLabel(event.from_status))}`
            : "Order status recorded"}
        </p>

        ${event.note
          ? `<p>${escapeHTML(event.note)}</p>`
          : ""}
      </div>
    `).join("");
  }

  function renderPage() {
    renderHeader();
    renderProducts();
    renderDelivery();
    renderTotals();
    renderTracking();
    renderTimeline();

    if ($("orderUnavailable")) {
      $("orderUnavailable").hidden = true;
    }

    if ($("orderContent")) {
      $("orderContent").hidden = false;
    }

    showLoading(false);
  }

  async function refreshOrder() {
    if (state.loading) return;

    state.loading = true;
    clearNotice();
    showLoading(true);

    try {
      await loadOrder(state.order.id);

      await Promise.all([
        loadShop(),
        loadOrderItems(),
        loadTracking(),
        loadTimeline()
      ]);

      renderPage();

      if (state.trackingAvailable && state.historyAvailable) {
        showNotice("Your order details have been refreshed.", "success");
      }

    } catch (error) {
      console.error("Order refresh failed:", error);

      showNotice(
        error.message || "Unable to refresh your order.",
        "error"
      );

      showLoading(false);

    } finally {
      state.loading = false;
    }
  }

  async function initialise() {
    if (!client) {
      showUnavailable(
        "MEI One could not connect to Supabase. Check your Supabase configuration."
      );
      return;
    }

    const orderId = getOrderId();

    if (!orderId) {
      showUnavailable(
        "No order ID was provided. Open this page from My Orders."
      );
      return;
    }

    showLoading(true);

    try {
      await authenticateCustomer();
      await loadOrder(orderId);

      await Promise.all([
        loadShop(),
        loadOrderItems(),
        loadTracking(),
        loadTimeline()
      ]);

      renderPage();

    } catch (error) {
      console.error("Could not load customer order:", error);

      showUnavailable(
        error.message ||
        "Your order could not be loaded. Please try again."
      );
    }
  }

  function bindEvents() {
    $("refreshOrder")?.addEventListener(
      "click",
      refreshOrder
    );
  }

  bindEvents();
  initialise();

})();
