
/*
 * MEI One Marketplace
 * File: public/js/marketplace-checkout.js
 *
 * Customer checkout and order submission.
 *
 * Requires:
 *   - Supabase client from js/config.js and js/supabase.js
 *   - SQL function: public.mei_create_marketplace_order
 *   - Checkout form IDs from marketplace.html
 *
 * Security:
 *   - No client-submitted prices or totals.
 *   - No service-role key.
 *   - Customer identity is verified by Supabase.
 *   - Order totals are calculated by the database.
 *   - Does not mark payments as paid.
 */

(() => {
  "use strict";

  const CONFIG = {
    rpcName: "mei_create_marketplace_order",

    // The cart key used by this checkout integration.
    cartStorageKey: "mei_marketplace_cart",

    // Existing MEI One pages.
    ordersPage: "marketplace-orders.html",
    marketplacePage: "marketplace.html",
    accountPage: "customer-dashboard.html"
  };

  const state = {
    client: null,
    user: null,
    submitting: false,
    cart: []
  };

  const el = {};

  function getElement(id) {
    return document.getElementById(id);
  }

  function cacheElements() {
    [
      "checkoutForm",
      "deliveryAddress",
      "deliveryPhone",
      "orderNotes",
      "checkoutTotal",
      "checkoutNotice",
      "placeOrder",
      "cartMessage",
      "cartItems",
      "cartCount",
      "cartSubtotal"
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

  function showNotice(message, type = "info") {
    const target = el.checkoutNotice || el.cartMessage;

    if (!target) {
      window.alert(message);
      return;
    }

    target.textContent = message;
    target.hidden = false;
    target.dataset.type = type;
    target.setAttribute("role", type === "error" ? "alert" : "status");
  }

  function hideNotice() {
    [el.checkoutNotice, el.cartMessage].forEach((target) => {
      if (!target) return;

      target.textContent = "";
      target.hidden = true;
      delete target.dataset.type;
    });
  }

  function setSubmitting(submitting) {
    state.submitting = submitting;

    if (el.placeOrder) {
      el.placeOrder.disabled = submitting;
      el.placeOrder.textContent = submitting
        ? "Placing order..."
        : "Place order";
    }
  }

  function readCart() {
    /*
     * Preferred integration:
     *   window.MEI_MARKETPLACE_CART
     *
     * Supported formats:
     *   [{ product_id: "...", quantity: 2 }]
     *   [{ id: "...", quantity: 2 }]
     *   { items: [...] }
     *
     * The localStorage key below is the standard checkout
     * storage key. If File 3 uses another key, update the
     * integration there or configure this key accordingly.
     */

    let source = window.MEI_MARKETPLACE_CART;

    if (!source) {
      try {
        const stored = localStorage.getItem(CONFIG.cartStorageKey);

        if (stored) {
          source = JSON.parse(stored);
        }
      } catch (error) {
        console.warn("Could not read marketplace cart:", error);
      }
    }

    if (source && !Array.isArray(source) && Array.isArray(source.items)) {
      source = source.items;
    }

    if (!Array.isArray(source)) {
      return [];
    }

    return source
      .map((item) => {
        const productId = item?.product_id || item?.id;
        const quantity = Number(item?.quantity);

        if (
          typeof productId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId) ||
          !Number.isSafeInteger(quantity) ||
          quantity < 1 ||
          quantity > 10000
        ) {
          return null;
        }

        return {
          product_id: productId,
          quantity
        };
      })
      .filter(Boolean);
  }

  function refreshCart() {
    state.cart = readCart();

    return state.cart;
  }

  function clearCart() {
    try {
      localStorage.removeItem(CONFIG.cartStorageKey);
    } catch (error) {
      console.warn("Could not clear marketplace cart:", error);
    }

    /*
     * Also clear the optional shared cart object if File 3
     * exposes it as a mutable array.
     */
    if (Array.isArray(window.MEI_MARKETPLACE_CART)) {
      window.MEI_MARKETPLACE_CART.length = 0;
    } else if (
      window.MEI_MARKETPLACE_CART &&
      Array.isArray(window.MEI_MARKETPLACE_CART.items)
    ) {
      window.MEI_MARKETPLACE_CART.items.length = 0;
    }

    state.cart = [];

    window.dispatchEvent(
      new CustomEvent("mei:cart-updated", {
        detail: { items: [] }
      })
    );
  }

  function validateCheckout() {
    refreshCart();

    if (!state.user) {
      return "Please sign in before placing an order.";
    }

    if (!state.cart.length) {
      return "Your shopping cart is empty.";
    }

    const address = String(el.deliveryAddress?.value || "").trim();
    const phone = String(el.deliveryPhone?.value || "").trim();
    const notes = String(el.orderNotes?.value || "").trim();

    if (address.length < 5 || address.length > 1000) {
      return "Enter a valid delivery address.";
    }

    if (phone.length < 7 || phone.length > 30) {
      return "Enter a valid delivery phone number.";
    }

    if (notes.length > 1000) {
      return "Order notes must not exceed 1,000 characters.";
    }

    return null;
  }

  function getCheckoutPayload() {
    return {
      p_items: state.cart.map((item) => ({
        product_id: item.product_id,
        quantity: item.quantity
      })),

      p_delivery_address: String(
        el.deliveryAddress.value
      ).trim(),

      p_delivery_phone: String(
        el.deliveryPhone.value
      ).trim(),

      p_customer_notes: String(
        el.orderNotes?.value || ""
      ).trim() || null
    };
  }

  function getRpcResult(data) {
    /*
     * PostgreSQL jsonb RPC results are normally returned
     * as an object. This also supports an array wrapper.
     */
    if (Array.isArray(data)) {
      return data[0] || null;
    }

    return data;
  }

  function displayOrderConfirmation(order) {
    const orderNumber = order?.order_number || "Created successfully";
    const total = Number(order?.total_amount);

    const formattedTotal = Number.isFinite(total)
      ? new Intl.NumberFormat("en-KE", {
          style: "currency",
          currency: order?.currency || "KES"
        }).format(total)
      : "Amount confirmed by marketplace";

    const target = el.checkoutNotice || el.cartMessage;

    if (target) {
      target.innerHTML = `
        <div class="mei-checkout-success">
          <strong>Order placed successfully!</strong>
          <p>Order number: ${escapeHTML(orderNumber)}</p>
          <p>Total: ${escapeHTML(formattedTotal)}</p>
          <p>Payment status: Awaiting payment</p>
          <a href="${CONFIG.ordersPage}" class="mei-checkout-order-link">
            View your orders
          </a>
        </div>
      `;

      target.hidden = false;
      target.dataset.type = "success";
      target.setAttribute("role", "status");
    } else {
      window.alert(
        `Order placed successfully.\nOrder number: ${orderNumber}\nTotal: ${formattedTotal}`
      );
    }

    /*
     * Close checkout only after the server confirms success.
     */
    const modal = getElement("checkoutModal");

    if (modal) {
      modal.hidden = true;
      modal.setAttribute("aria-hidden", "true");
    }

    const drawer = getElement("cartDrawer");

    if (drawer) {
      drawer.classList.remove("open");
      drawer.setAttribute("aria-hidden", "true");
    }
  }

  async function placeOrder(event) {
    if (event) {
      event.preventDefault();
    }

    if (state.submitting) return;

    hideNotice();

    const validationMessage = validateCheckout();

    if (validationMessage) {
      showNotice(validationMessage, "warning");
      return;
    }

    if (!state.client) {
      showNotice("Marketplace connection is unavailable.", "error");
      return;
    }

    setSubmitting(true);

    try {
      /*
       * Recheck authentication immediately before submission.
       */
      const { data: authData, error: authError } =
        await state.client.auth.getUser();

      if (authError || !authData?.user) {
        throw new Error("Your session has expired. Please sign in again.");
      }

      state.user = authData.user;

      const payload = getCheckoutPayload();

      /*
       * No price, subtotal, delivery fee or total is sent.
       * The database calculates all authoritative values.
       */
      const { data, error } = await state.client.rpc(
        CONFIG.rpcName,
        payload
      );

      if (error) {
        throw new Error(error.message || "Order creation failed.");
      }

      const result = getRpcResult(data);

      if (!result || result.success !== true || !result.order?.id) {
        throw new Error(
          result?.message || "The marketplace could not confirm your order."
        );
      }

      clearCart();

      displayOrderConfirmation(result.order);

      /*
       * Update any other cart UI listening for this event.
       */
      window.dispatchEvent(
        new CustomEvent("mei:order-created", {
          detail: {
            orderId: result.order.id,
            orderNumber: result.order.order_number
          }
        })
      );

    } catch (error) {
      console.error("Marketplace checkout failed:", error);

      showNotice(
        error.message ||
          "We could not place your order. Please review your details and try again.",
        "error"
      );

    } finally {
      setSubmitting(false);
    }
  }

  async function initialise() {
    cacheElements();

    const client =
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase;

    if (!client) {
      showNotice(
        "Marketplace connection is unavailable. Please try again later.",
        "error"
      );
      return;
    }

    state.client = client;

    const { data, error } = await client.auth.getUser();

    if (error || !data?.user) {
      showNotice("Please sign in to continue checkout.", "warning");

      if (el.placeOrder) {
        el.placeOrder.disabled = true;
      }

      return;
    }

    state.user = data.user;

    refreshCart();

    if (el.checkoutForm) {
      el.checkoutForm.addEventListener("submit", placeOrder);
    }

    /*
     * Fallback for pages where the Place Order button is
     * not inside the checkout form.
     */
    if (el.placeOrder && !el.checkoutForm?.contains(el.placeOrder)) {
      el.placeOrder.addEventListener("click", placeOrder);
    }

    /*
     * Keep the checkout integration in sync with File 3
     * when the storefront cart changes.
     */
    window.addEventListener("mei:cart-updated", () => {
      refreshCart();
    });

    console.info("MEI One checkout integration initialised.");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialise);
  } else {
    initialise();
  }

  /*
   * Optional public integration for the storefront.
   */
  window.MEI_CHECKOUT = {
    refreshCart,
    placeOrder,
    getCart: () => [...state.cart]
  };

})();
