 * MEI One Marketplace — Customer Order History
 * File: public/js/marketplace-orders.js
 *
 * Reads:
 *   public.marketplace_orders
 *   public.marketplace_order_items
 *   public.marketplace_shops
 *
 * Security:
 *   - Requires an authenticated customer.
 *   - Queries only the signed-in customer's orders.
 *   - Relies on Supabase RLS for access control.
 *   - Never changes order, payment or delivery status.
 *   - Never exposes a service-role key.
 */

(() => {
  "use strict";

  const TABLES = {
    orders: "marketplace_orders",
    items: "marketplace_order_items",
    shops: "marketplace_shops"
  };

  const ORDER_COLUMNS = [
    "id",
    "order_number",
    "customer_user_id",
    "shop_id",
    "order_status",
    "subtotal",
    "delivery_fee",
    "total_amount",
    "currency",
    "payment_status",
    "delivery_address",
    "delivery_phone",
    "customer_notes",
    "created_at",
    "updated_at"
  ].join(",");

  const ITEM_COLUMNS = [
    "id",
    "order_id",
    "product_id",
    "product_name",
    "quantity",
    "unit_price",
    "line_total",
    "created_at"
  ].join(",");

  const state = {
    client: null,
    user: null,
    orders: [],
    itemsByOrder: new Map(),
    shopsById: new Map(),
    loading: false
  };

  const el = {};

  function getElement(id) {
    return document.getElementById(id);
  }

  function cacheElements() {
    [
      "summaryTotal",
      "summaryPending",
      "summaryDelivered",
      "ordersSearch",
      "ordersStatusFilter",
      "ordersList",
      "ordersLoading",
      "ordersEmpty",
      "ordersNotice",
      "refreshOrders",
      "ordersSignOut",
      "ordersYear"
    ].forEach((id) => {
      el[id] = getElement(id);
    });
  }

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => {
      const entities = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      };

      return entities[char];
    });
  }

  function money(amount, currency = "KES") {
    const numericAmount = Number(amount);
    const safeCurrency = String(currency || "KES").toUpperCase();

    if (!Number.isFinite(numericAmount)) {
      return `${safeCurrency} 0.00`;
    }

    try {
      return new Intl.NumberFormat("en-KE", {
        style: "currency",
        currency: safeCurrency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      }).format(numericAmount);
    } catch {
      return `${safeCurrency} ${numericAmount.toFixed(2)}`;
    }
  }

  function formatDate(value) {
    if (!value) return "Date unavailable";

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "Date unavailable";
    }

    return new Intl.DateTimeFormat("en-KE", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }).format(date);
  }

  function normaliseStatus(value) {
    return String(value || "unknown")
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
  }

  function readableStatus(value) {
    return String(value || "Unknown")
      .trim()
      .replace(/[_-]+/g, " ")
      .replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  function statusClass(value) {
    const status = normaliseStatus(value);

    if (
      [
        "delivered",
        "completed",
        "paid",
        "successful"
      ].includes(status)
    ) {
      return "success";
    }

    if (
      [
        "cancelled",
        "canceled",
        "failed",
        "rejected",
        "refunded"
      ].includes(status)
    ) {
      return "danger";
    }

    if (
      [
        "confirmed",
        "processing",
        "ready",
        "shipped",
        "dispatched",
        "out_for_delivery"
      ].includes(status)
    ) {
      return "info";
    }

    if (
      [
        "pending",
        "awaiting_payment",
        "unpaid",
        "on_hold"
      ].includes(status)
    ) {
      return "warning";
    }

    return "neutral";
  }

  function showNotice(message, type = "info") {
    if (!el.ordersNotice) return;

    el.ordersNotice.textContent = message;
    el.ordersNotice.hidden = false;
    el.ordersNotice.dataset.type = type;
  }

  function hideNotice() {
    if (!el.ordersNotice) return;

    el.ordersNotice.textContent = "";
    el.ordersNotice.hidden = true;
    delete el.ordersNotice.dataset.type;
  }

  function setLoading(loading) {
    state.loading = loading;

    if (el.ordersLoading) {
      el.ordersLoading.hidden = !loading;
    }

    if (el.refreshOrders) {
      el.refreshOrders.disabled = loading;
      el.refreshOrders.textContent = loading
        ? "Loading..."
        : "Refresh orders";
    }
  }

  function showEmpty(message) {
    if (el.ordersEmpty) {
      el.ordersEmpty.hidden = false;
      el.ordersEmpty.textContent = message;
    }

    if (el.ordersList) {
      el.ordersList.innerHTML = "";
    }
  }

  function hideEmpty() {
    if (el.ordersEmpty) {
      el.ordersEmpty.hidden = true;
    }
  }

  function getShopName(shopId) {
    const shop = state.shopsById.get(shopId);

    return shop?.shop_name || "MEI One Marketplace Seller";
  }

  function getItems(orderId) {
    return state.itemsByOrder.get(orderId) || [];
  }

  function getOrderDetailsUrl(orderId) {
    return `order-detail.html?id=${encodeURIComponent(orderId)}`;
  }

  function renderSummary() {
    const orders = state.orders;

    const pendingCount = orders.filter((order) => {
      const status = normaliseStatus(order.order_status);

      return [
        "pending",
        "confirmed",
        "processing",
        "ready",
        "awaiting_payment",
        "on_hold"
      ].includes(status);
    }).length;

    const deliveredCount = orders.filter((order) => {
      const status = normaliseStatus(order.order_status);

      return ["delivered", "completed"].includes(status);
    }).length;

    if (el.summaryTotal) {
      el.summaryTotal.textContent = String(orders.length);
    }

    if (el.summaryPending) {
      el.summaryPending.textContent = String(pendingCount);
    }

    if (el.summaryDelivered) {
      el.summaryDelivered.textContent = String(deliveredCount);
    }
  }

  function renderItem(item, currency) {
    const quantity = Number(item.quantity) || 0;

    return `
      <div class="mei-order-product">
        <div class="mei-order-product-info">
          <strong>${escapeHTML(item.product_name || "Product")}</strong>
          <span>Quantity: ${quantity}</span>
        </div>

        <div class="mei-order-product-price">
          <span>${money(item.unit_price, currency)} each</span>
          <strong>${money(item.line_total, currency)}</strong>
        </div>
      </div>
    `;
  }

  function renderOrder(order) {
    const items = getItems(order.id);
    const orderStatus = order.order_status || "unknown";
    const paymentStatus = order.payment_status || "unknown";
    const currency = order.currency || "KES";
    const shopName = getShopName(order.shop_id);

    const itemMarkup = items.length
      ? items.map((item) => renderItem(item, currency)).join("")
      : `<p class="mei-order-no-items">No order item details are available.</p>`;

    const address = order.delivery_address
      ? escapeHTML(order.delivery_address)
      : "No delivery address recorded";

    const phone = order.delivery_phone
      ? escapeHTML(order.delivery_phone)
      : "No delivery phone recorded";

    const notes = order.customer_notes
      ? `
        <div class="mei-order-notes">
          <strong>Order notes</strong>
          <p>${escapeHTML(order.customer_notes)}</p>
        </div>
      `
      : "";

    return `
      <article
        class="mei-order-card"
        data-order-id="${escapeHTML(order.id)}"
      >

        <div class="mei-order-header">
          <div>
            <span class="mei-order-label">Order number</span>

            <strong class="mei-order-number">
              ${escapeHTML(order.order_number || "Order")}
            </strong>

            <span class="mei-order-date">
              ${escapeHTML(formatDate(order.created_at))}
            </span>
          </div>

          <div class="mei-order-statuses">
            <span class="mei-status mei-status-${statusClass(orderStatus)}">
              ${escapeHTML(readableStatus(orderStatus))}
            </span>

            <span class="mei-status mei-status-${statusClass(paymentStatus)}">
              Payment: ${escapeHTML(readableStatus(paymentStatus))}
            </span>
          </div>
        </div>

        <div class="mei-order-shop">
          <strong>Seller:</strong>
          ${escapeHTML(shopName)}
        </div>

        <div class="mei-order-items">
          ${itemMarkup}
        </div>

        <div class="mei-order-delivery">
          <div>
            <strong>Delivery address</strong>
            <span>${address}</span>
          </div>

          <div>
            <strong>Delivery phone</strong>
            <span>${phone}</span>
          </div>
        </div>

        ${notes}

        <div class="mei-order-total">
          <div>
            <span>Subtotal</span>
            <strong>${money(order.subtotal, currency)}</strong>
          </div>

          <div>
            <span>Delivery fee</span>
            <strong>${money(order.delivery_fee, currency)}</strong>
          </div>

          <div class="mei-order-grand-total">
            <span>Order total</span>
            <strong>${money(order.total_amount, currency)}</strong>
          </div>
        </div>

        <div class="mei-order-actions">
          <a
            class="mei-order-details-link"
            href="${escapeHTML(getOrderDetailsUrl(order.id))}"
            aria-label="View details for order ${escapeHTML(order.order_number || "")}"
          >
            View order details
          </a>
        </div>

      </article>
    `;
  }

  function getFilteredOrders() {
    const searchTerm = String(el.ordersSearch?.value || "")
      .trim()
      .toLowerCase();

    const selectedStatus = normaliseStatus(
      el.ordersStatusFilter?.value || "all"
    );

    return state.orders.filter((order) => {
      const status = normaliseStatus(order.order_status);

      const matchesStatus =
        selectedStatus === "all" ||
        selectedStatus === "" ||
        status === selectedStatus;

      const searchableText = [
        order.order_number,
        order.order_status,
        order.payment_status,
        order.delivery_address,
        order.delivery_phone,
        getShopName(order.shop_id),
        ...getItems(order.id).map((item) => item.product_name)
      ]
        .join(" ")
        .toLowerCase();

      const matchesSearch =
        !searchTerm || searchableText.includes(searchTerm);

      return matchesStatus && matchesSearch;
    });
  }

  function renderOrders() {
    renderSummary();

    const filteredOrders = getFilteredOrders();

    if (!filteredOrders.length) {
      if (state.orders.length) {
        showEmpty("No orders match your search or selected filter.");
      } else {
        showEmpty("You have not placed any marketplace orders yet.");
      }

      return;
    }

    hideEmpty();

    if (el.ordersList) {
      el.ordersList.innerHTML = filteredOrders
        .map(renderOrder)
        .join("");
    }
  }

  async function loadShops(shopIds) {
    state.shopsById.clear();

    if (!shopIds.length) return;

    const { data, error } = await state.client
      .from(TABLES.shops)
      .select("id,shop_name")
      .in("id", shopIds);

    if (error) {
      // Shop names are supplementary. Orders remain viewable without them.
      console.warn("Marketplace shop names unavailable:", error.message);
      return;
    }

    (data || []).forEach((shop) => {
      state.shopsById.set(shop.id, shop);
    });
  }

  async function loadOrderItems(orderIds) {
    state.itemsByOrder.clear();

    if (!orderIds.length) return;

    const { data, error } = await state.client
      .from(TABLES.items)
      .select(ITEM_COLUMNS)
      .in("order_id", orderIds)
      .order("created_at", { ascending: true });

    if (error) {
      throw new Error(`Could not load order items: ${error.message}`);
    }

    (data || []).forEach((item) => {
      const existing = state.itemsByOrder.get(item.order_id) || [];

      existing.push(item);
      state.itemsByOrder.set(item.order_id, existing);
    });
  }

  async function loadOrders() {
    if (state.loading || !state.client || !state.user) return;

    setLoading(true);
    hideNotice();

    try {
      /*
       * customer_user_id is the verified ownership column.
       * The matching RLS policy independently restricts access
       * to orders belonging to auth.uid().
       */
      const { data, error } = await state.client
        .from(TABLES.orders)
        .select(ORDER_COLUMNS)
        .eq("customer_user_id", state.user.id)
        .order("created_at", { ascending: false });

      if (error) {
        throw new Error(`Could not load orders: ${error.message}`);
      }

      state.orders = data || [];

      const orderIds = state.orders.map((order) => order.id);

      const shopIds = [
        ...new Set(
          state.orders
            .map((order) => order.shop_id)
            .filter(Boolean)
        )
      ];

      // Order cards must remain visible even if supplementary item or
      // seller lookups fail. A secondary lookup must never reset a
      // successfully retrieved order list to zero.
      try {
        await loadOrderItems(orderIds);
      } catch (itemsError) {
        console.error("Marketplace order items unavailable:", itemsError);
        showNotice(
          "Your orders loaded, but some product details could not be retrieved.",
          "warning"
        );
      }

      await loadShops(shopIds);
      renderOrders();
    } catch (error) {
      console.error("Marketplace order history error:", error);

      state.orders = [];
      state.itemsByOrder.clear();
      state.shopsById.clear();

      renderSummary();

      showEmpty("We could not load your orders. Please try again.");

      showNotice(
        error.message || "An error occurred while loading your orders.",
        "error"
      );
    } finally {
      setLoading(false);
    }
  }

  async function signOut() {
    if (!state.client) return;

    if (el.ordersSignOut) {
      el.ordersSignOut.disabled = true;
    }

    const { error } = await state.client.auth.signOut();

    if (error) {
      console.error("Sign out failed:", error);

      showNotice("Could not sign out. Please try again.", "error");

      if (el.ordersSignOut) {
        el.ordersSignOut.disabled = false;
      }

      return;
    }

    window.location.href = "marketplace.html";
  }

  async function initialise() {
    cacheElements();

    if (el.ordersYear) {
      el.ordersYear.textContent = String(new Date().getFullYear());
    }

    const client =
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase;

    if (!client) {
      showNotice(
        "Marketplace connection is unavailable. Check your Supabase configuration.",
        "error"
      );

      showEmpty("The marketplace service is currently unavailable.");
      return;
    }

    state.client = client;

    try {
      const { data, error } = await client.auth.getUser();

      if (error || !data?.user) {
        showNotice(
          "Please sign in to view your marketplace orders.",
          "warning"
        );

        window.setTimeout(() => {
          window.location.href = "customer-dashboard.html";
        }, 1200);

        return;
      }

      state.user = data.user;

      if (el.refreshOrders) {
        el.refreshOrders.addEventListener("click", loadOrders);
      }

      if (el.ordersSearch) {
        el.ordersSearch.addEventListener("input", renderOrders);
      }

      if (el.ordersStatusFilter) {
        el.ordersStatusFilter.addEventListener("change", renderOrders);
      }

      if (el.ordersSignOut) {
        el.ordersSignOut.addEventListener("click", signOut);
      }

      await loadOrders();

      /*
       * Refresh the visible order history when the authentication
       * state changes. This does not modify order records.
       */
      client.auth.onAuthStateChange((event, session) => {
        if (event === "SIGNED_OUT" || !session?.user) {
          window.location.href = "customer-dashboard.html";
        }
      });
    } catch (error) {
      console.error("Marketplace initialisation error:", error);

      showNotice(
        "Could not initialise your marketplace account. Please refresh the page.",
        "error"
      );

      showEmpty("The marketplace service is currently unavailable.");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialise);
  } else {
    initialise();
  }
})();
