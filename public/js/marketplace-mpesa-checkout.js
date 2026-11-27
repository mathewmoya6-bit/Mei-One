
/* ==========================================================================
   MEI ONE MARKETPLACE — CUSTOMER M-PESA CHECKOUT
   File: public/js/marketplace-mpesa-checkout.js

   Integrates:
   - mei_create_marketplace_order (File 9)
   - marketplace-mpesa-stkpush (File 20)
   - marketplace-mpesa-status (File 23)

   Replaces the previous File 10 checkout handler.

   Security:
   - Uses the authenticated Supabase session.
   - Never exposes the service-role key.
   - Never trusts browser-supplied prices.
   - Does not mark orders as paid.
   ========================================================================== */

(function () {
  "use strict";

  const CONFIG = {
    cartKey: "mei_one_marketplace_cart_v1",
    orderRpc: "mei_create_marketplace_order",
    stkFunction: "marketplace-mpesa-stkpush",
    statusFunction: "marketplace-mpesa-status",
    pollIntervalMs: 5000,
    maxPollAttempts: 24,
    requestTimeoutMs: 30000
  };

  const state = {
    submitting: false,
    polling: false,
    currentOrderId: null,
    currentOrderNumber: null
  };

  const elements = {};

  // ------------------------------------------------------------------------
  // DOM helpers
  // ------------------------------------------------------------------------

  function getElement(id) {
    return document.getElementById(id);
  }

  function cacheElements() {
    [
      "checkoutForm",
      "checkoutNotice",
      "checkoutAddress",
      "deliveryAddress",
      "deliveryPhone",
      "orderNotes",
      "checkoutTotal",
      "placeOrder",
      "cartMessage",
      "cartCount"
    ].forEach((id) => {
      elements[id] = getElement(id);
    });
  }

  function showMessage(message, type = "info") {
    const target =
      elements.checkoutNotice ||
      elements.cartMessage;

    if (!target) {
      console.info("[MEI Marketplace]", message);
      return;
    }

    target.textContent = message;
    target.className = `checkout-notice is-${type}`;
    target.setAttribute("role", type === "error" ? "alert" : "status");
    target.setAttribute("aria-live", "polite");
    target.hidden = false;
  }

  function clearMessage() {
    const target = elements.checkoutNotice;

    if (!target) return;

    target.textContent = "";
    target.hidden = true;
  }

  function setSubmitting(value) {
    state.submitting = value;

    if (elements.placeOrder) {
      elements.placeOrder.disabled = value;
      elements.placeOrder.setAttribute(
        "aria-busy",
        value ? "true" : "false"
      );

      elements.placeOrder.textContent = value
        ? "Processing..."
        : "Place order and pay";
    }
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ------------------------------------------------------------------------
  // Supabase client
  // ------------------------------------------------------------------------

  function getSupabase() {
    return (
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null
    );
  }

  async function getAuthenticatedSession(supabase) {
    const {
      data,
      error
    } = await supabase.auth.getSession();

    if (error) {
      throw new Error("Unable to verify your sign-in session.");
    }

    if (!data || !data.session || !data.session.access_token) {
      throw new Error("Please sign in before placing your order.");
    }

    return data.session;
  }

  // ------------------------------------------------------------------------
  // Cart handling
  // ------------------------------------------------------------------------

  function readCart() {
    let raw;

    try {
      raw = localStorage.getItem(CONFIG.cartKey);
    } catch {
      throw new Error("Your shopping cart could not be accessed.");
    }

    if (!raw) {
      throw new Error("Your shopping cart is empty.");
    }

    let stored;

    try {
      stored = JSON.parse(raw);
    } catch {
      throw new Error("Your shopping cart is invalid. Please refresh it.");
    }

    if (
      !stored ||
      typeof stored !== "object" ||
      Array.isArray(stored)
    ) {
      throw new Error("Your shopping cart is invalid.");
    }

    const items = Object.entries(stored).map(([productId, item]) => {
      const quantity = Number(item && item.qty);

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(productId)
      ) {
        throw new Error("A product in your cart has an invalid ID.");
      }

      if (
        !Number.isSafeInteger(quantity) ||
        quantity < 1 ||
        quantity > 10000
      ) {
        throw new Error("A product quantity in your cart is invalid.");
      }

      return {
        product_id: productId,
        quantity
      };
    });

    if (items.length === 0) {
      throw new Error("Your shopping cart is empty.");
    }

    return items;
  }

  function clearCartAfterOrderCreated() {
    try {
      localStorage.removeItem(CONFIG.cartKey);
    } catch (error) {
      console.error("Cart cleanup failed:", error);
    }

    if (elements.cartCount) {
      elements.cartCount.textContent = "0";
    }

    document.dispatchEvent(
      new CustomEvent("mei:marketplace-cart-updated")
    );
  }

  // ------------------------------------------------------------------------
  // Checkout form validation
  // ------------------------------------------------------------------------

  function getCheckoutDetails() {
    const addressElement =
      elements.deliveryAddress ||
      elements.checkoutAddress;

    const phoneElement = elements.deliveryPhone;
    const notesElement = elements.orderNotes;

    const address = addressElement
      ? String(addressElement.value || "").trim()
      : "";

    const phone = phoneElement
      ? String(phoneElement.value || "").trim()
      : "";

    const notes = notesElement
      ? String(notesElement.value || "").trim()
      : "";

    if (address.length < 5) {
      throw new Error("Enter your complete delivery address.");
    }

    if (address.length > 1000) {
      throw new Error("Your delivery address is too long.");
    }

    if (!phone) {
      throw new Error("Enter the M-Pesa phone number.");
    }

    if (phone.length > 20) {
      throw new Error("Check the M-Pesa phone number.");
    }

    if (notes.length > 1000) {
      throw new Error("Your order notes are too long.");
    }

    return {
      address,
      phone,
      notes: notes || null
    };
  }

  // ------------------------------------------------------------------------
  // Create order
  //
  // The database function calculates the actual prices and checks stock.
  // No price or total is accepted from the browser.
  // ------------------------------------------------------------------------

  async function createMarketplaceOrder(
    supabase,
    items,
    details
  ) {
    const {
      data,
      error
    } = await supabase.rpc(CONFIG.orderRpc, {
      p_items: items,
      p_delivery_address: details.address,
      p_delivery_phone: details.phone,
      p_customer_notes: details.notes
    });

    if (error) {
      console.error("Marketplace order RPC failed:", error.message);

      throw new Error(
        "Your order could not be created. Please refresh your cart and try again."
      );
    }

    let result = data;

    if (Array.isArray(result)) {
      result = result[0];
    }

    if (typeof result === "string") {
      try {
        result = JSON.parse(result);
      } catch {
        throw new Error("The order service returned an invalid response.");
      }
    }

    if (!result || result.success !== true || !result.order) {
      const message =
        result && typeof result.message === "string"
          ? result.message
          : "The order could not be created.";

      throw new Error(message);
    }

    const order = result.order;

    if (!order.id) {
      throw new Error(
        "The order was created but its reference could not be retrieved. Contact MEI One support before submitting again."
      );
    }

    return order;
  }

  // ------------------------------------------------------------------------
  // Initiate M-Pesa STK Push
  // ------------------------------------------------------------------------

  async function initiateMpesaPayment(
    supabase,
    orderId,
    phone
  ) {
    const {
      data,
      error
    } = await supabase.functions.invoke(
      CONFIG.stkFunction,
      {
        body: {
          order_id: orderId,
          phone_number: phone
        }
      }
    );

    if (error) {
      console.error("STK Push initiation error:", error.message);

      // The function may have reached Safaricom even if the browser
      // experienced a network error. Do not create another order.
      throw new Error(
        "Your order has been created, but the payment request could not be confirmed. Check your order status before trying again."
      );
    }

    if (!data || data.success !== true) {
      const message =
        data && typeof data.error === "string"
          ? data.error
          : "M-Pesa could not initiate the payment.";

      throw new Error(message);
    }

    return data;
  }

  // ------------------------------------------------------------------------
  // Check payment status using File 23
  // ------------------------------------------------------------------------

  async function getPaymentStatus(
    supabase,
    orderId
  ) {
    const {
      data,
      error
    } = await supabase.functions.invoke(
      CONFIG.statusFunction,
      {
        body: {
          order_id: orderId
        }
      }
    );

    if (error) {
      console.warn(
        "Payment status check failed:",
        error.message
      );

      return null;
    }

    if (!data || data.success !== true || !data.payment) {
      return null;
    }

    return data;
  }

  // ------------------------------------------------------------------------
  // Payment status messages
  // ------------------------------------------------------------------------

  function displayPaymentStatus(result) {
    const payment = result.payment;
    const order = result.order;

    switch (payment.status) {
      case "paid":
        showMessage(
          `Payment confirmed! Order ${order.order_number} has been paid successfully.`,
          "success"
        );
        return "paid";

      case "processing":
        showMessage(
          `M-Pesa request sent for order ${order.order_number}. Check your phone and enter your M-Pesa PIN.`,
          "info"
        );
        return "processing";

      case "pending":
        showMessage(
          `Order ${order.order_number} is awaiting payment processing.`,
          "info"
        );
        return "processing";

      case "failed":
        showMessage(
          `Payment was unsuccessful for order ${order.order_number}. Check your M-Pesa messages before attempting another payment.`,
          "error"
        );
        return "failed";

      case "cancelled":
        showMessage(
          `Payment for order ${order.order_number} was cancelled.`,
          "error"
        );
        return "failed";

      case "refunded":
        showMessage(
          `The payment for order ${order.order_number} has been recorded as refunded.`,
          "info"
        );
        return "finished";

      case "reconciliation_required":
        showMessage(
          `Order ${order.order_number} requires payment verification. Please do not pay again. Contact MEI One support.`,
          "warning"
        );
        return "finished";

      case "unpaid":
        showMessage(
          `Order ${order.order_number} has been created but payment is not confirmed.`,
          "warning"
        );
        return "unpaid";

      default:
        showMessage(
          "Your payment status is not yet available. Please check your orders.",
          "warning"
        );
        return "unknown";
    }
  }

  // ------------------------------------------------------------------------
  // Poll payment status
  // ------------------------------------------------------------------------

  async function pollPaymentStatus(
    supabase,
    orderId,
    orderNumber
  ) {
    if (state.polling) return;

    state.polling = true;

    try {
      for (
        let attempt = 1;
        attempt <= CONFIG.maxPollAttempts;
        attempt++
      ) {
        await delay(CONFIG.pollIntervalMs);

        const result = await getPaymentStatus(
          supabase,
          orderId
        );

        if (!result) {
          showMessage(
            `Payment request for order ${orderNumber} was sent. We are still waiting for confirmation. You can check your order page for updates.`,
            "info"
          );
          continue;
        }

        const outcome = displayPaymentStatus(result);

        if (
          outcome === "paid" ||
          outcome === "failed" ||
          outcome === "finished" ||
          outcome === "unpaid"
        ) {
          return;
        }
      }

      showMessage(
        `Order ${orderNumber} is awaiting payment confirmation. Do not submit another payment while this request is unresolved. Check your orders page for the latest status.`,
        "warning"
      );
    } finally {
      state.polling = false;
    }
  }

  // ------------------------------------------------------------------------
  // Checkout workflow
  // ------------------------------------------------------------------------

  async function handleCheckout(event) {
    event.preventDefault();
    event.stopImmediatePropagation();

    if (state.submitting) return;

    clearMessage();
    setSubmitting(true);

    let orderCreated = false;

    try {
      const supabase = getSupabase();

      if (!supabase) {
        throw new Error(
          "MEI One connection is unavailable. Refresh the page and try again."
        );
      }

      await getAuthenticatedSession(supabase);

      const items = readCart();
      const details = getCheckoutDetails();

      showMessage("Creating your marketplace order...", "info");

      // Step 1: Create order in the database.
      const order = await createMarketplaceOrder(
        supabase,
        items,
        details
      );

      orderCreated = true;

      state.currentOrderId = order.id;
      state.currentOrderNumber =
        order.order_number || order.id;

      // The order now exists. Clear the cart so the customer does not
      // accidentally create a duplicate order by submitting again.
      clearCartAfterOrderCreated();

      showMessage(
        `Order ${state.currentOrderNumber} created. Preparing M-Pesa payment...`,
        "info"
      );

      // Step 2: Initiate STK Push for this existing order.
      let stkResult;

      try {
        stkResult = await initiateMpesaPayment(
          supabase,
          order.id,
          details.phone
        );
      } catch (error) {
        showMessage(
          `Order ${state.currentOrderNumber} has been created. ${error.message} Do not create another order. Check your order history for payment progress.`,
          "warning"
        );

        return;
      }

      if (stkResult.status === "processing") {
        showMessage(
          stkResult.message ||
            `M-Pesa payment request sent for order ${state.currentOrderNumber}. Enter your PIN on your phone.`,
          "info"
        );
      } else {
        showMessage(
          stkResult.message ||
            "M-Pesa payment request submitted.",
          "info"
        );
      }

      // Step 3: Poll File 23 for authoritative order/payment state.
      await pollPaymentStatus(
        supabase,
        order.id,
        state.currentOrderNumber
      );
    } catch (error) {
      console.error(
        "MEI One checkout failed:",
        error instanceof Error ? error.message : error
      );

      if (orderCreated) {
        showMessage(
          `Your order has been created. ${error.message} Please check your orders page before trying again.`,
          "warning"
        );
      } else {
        showMessage(
          error instanceof Error
            ? error.message
            : "Checkout could not be completed.",
          "error"
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  // ------------------------------------------------------------------------
  // Install checkout handler
  // ------------------------------------------------------------------------

  function initialise() {
    cacheElements();

    const form = elements.checkoutForm;

    if (!form) {
      console.warn(
        "MEI One checkout form was not found. Checkout integration not installed."
      );
      return;
    }

    if (form.dataset.meiMpesaCheckoutInstalled === "true") {
      return;
    }

    form.dataset.meiMpesaCheckoutInstalled = "true";

    // Capture phase prevents the old File 10 checkout listener or
    // other form handlers from submitting a second order.
    form.addEventListener(
      "submit",
      handleCheckout,
      true
    );

    console.info(
      "MEI One marketplace M-Pesa checkout installed."
    );
  }

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      initialise,
      { once: true }
    );
  } else {
    initialise();
  }
})();
