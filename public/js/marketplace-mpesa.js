
/**
 * MEI One Marketplace — Customer M-Pesa Checkout
 * File: public/js/marketplace-mpesa.js
 *
 * Responsibilities:
 * 1. Intercept marketplace checkout before the legacy checkout handler.
 * 2. Create an order through mei_create_marketplace_order.
 * 3. Initiate an authenticated M-Pesa STK Push.
 * 4. Poll the authenticated payment-status Edge Function.
 * 5. Clear the cart only after verified payment confirmation.
 *
 * No Daraja credentials or Supabase service-role key belong in this file.
 */

(() => {
  "use strict";

  const CONFIG = {
    supabaseUrl: "https://tsvejnzxrxrrecgquxbq.supabase.co",
    cartKey: "mei_one_marketplace_cart_v1",
    pendingOrderKey: "mei_one_marketplace_pending_order_v1",
    stkFunction: "marketplace-mpesa-stkpush",
    statusFunction: "marketplace-mpesa-status",
    createOrderRpc: "mei_create_marketplace_order",
    pollIntervalMs: 5000,
    maxPollDurationMs: 180000
  };

  const state = {
    client: null,
    submitting: false,
    polling: false,
    orderId: null,
    orderNumber: null,
    paymentStarted: false
  };

  const elements = {};

  function getElement(id) {
    return document.getElementById(id);
  }

  function getClient() {
    return (
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null
    );
  }

  function getElements() {
    elements.form = getElement("checkoutForm");
    elements.address = getElement("deliveryAddress");
    elements.deliveryPhone = getElement("deliveryPhone");
    elements.paymentPhone = getElement("paymentPhone");
    elements.paymentMethod = getElement("paymentMethod");
    elements.notes = getElement("orderNotes");
    elements.submit = getElement("placeOrder");
    elements.notice = getElement("checkoutNotice");
    elements.paymentStatus = getElement("mpesaPaymentStatus");
    elements.paymentReference = getElement("mpesaPaymentReference");
    elements.cartMessage = getElement("cartMessage");
  }

  function showNotice(message, type = "info") {
    if (!elements.notice) return;

    elements.notice.hidden = false;
    elements.notice.textContent = message;
    elements.notice.dataset.type = type;
  }

  function showPaymentStatus(message, type = "info") {
    if (!elements.paymentStatus) return;

    elements.paymentStatus.hidden = false;
    elements.paymentStatus.textContent = message;
    elements.paymentStatus.dataset.type = type;
  }

  function showReference(message) {
    if (!elements.paymentReference) return;

    elements.paymentReference.hidden = !message;
    elements.paymentReference.textContent = message || "";
  }

  function setBusy(busy, label) {
    if (!elements.submit) return;

    elements.submit.disabled = busy;
    elements.submit.setAttribute("aria-busy", String(busy));

    if (label) {
      elements.submit.textContent = label;
    } else {
      elements.submit.textContent = "Place order and pay with M-Pesa";
    }
  }

  function normalisePhone(value) {
    let phone = String(value || "").replace(/\D/g, "");

    if (phone.startsWith("0") && phone.length === 10) {
      phone = "254" + phone.substring(1);
    } else if (phone.startsWith("7") && phone.length === 9) {
      phone = "254" + phone;
    } else if (phone.startsWith("1") && phone.length === 9) {
      phone = "254" + phone;
    }

    if (!/^254[17]\d{8}$/.test(phone)) {
      throw new Error(
        "Enter a valid Kenyan M-Pesa number, for example 0712345678 or 254712345678."
      );
    }

    return phone;
  }

  function readCart() {
    let stored;

    try {
      stored = localStorage.getItem(CONFIG.cartKey);
    } catch {
      throw new Error("Your shopping cart could not be accessed.");
    }

    if (!stored) return [];

    let cart;

    try {
      cart = JSON.parse(stored);
    } catch {
      throw new Error("Your shopping cart data is invalid. Please refresh the page.");
    }

    if (!cart || typeof cart !== "object" || Array.isArray(cart)) {
      throw new Error("Your shopping cart is empty or invalid.");
    }

    const items = Object.entries(cart).map(([productId, item]) => {
      const quantity = Number(item && item.qty);

      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId) ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1
      ) {
        throw new Error("A product in your cart has invalid information.");
      }

      return {
        product_id: productId,
        quantity
      };
    });

    if (!items.length) {
      throw new Error("Your shopping cart is empty.");
    }

    return items;
  }

  function savePendingOrder(order) {
    state.orderId = order.id;
    state.orderNumber = order.order_number || null;

    try {
      sessionStorage.setItem(
        CONFIG.pendingOrderKey,
        JSON.stringify({
          id: state.orderId,
          order_number: state.orderNumber,
          saved_at: new Date().toISOString()
        })
      );
    } catch {
      // Payment can continue even if session storage is unavailable.
    }
  }

  function restorePendingOrder() {
    try {
      const raw = sessionStorage.getItem(CONFIG.pendingOrderKey);
      if (!raw) return;

      const saved = JSON.parse(raw);

      if (
        saved &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(saved.id)
      ) {
        state.orderId = saved.id;
        state.orderNumber = saved.order_number || null;
      }
    } catch {
      state.orderId = null;
      state.orderNumber = null;
    }
  }

  function clearPendingOrder() {
    state.orderId = null;
    state.orderNumber = null;
    state.paymentStarted = false;

    try {
      sessionStorage.removeItem(CONFIG.pendingOrderKey);
    } catch {
      // Nothing else is required.
    }
  }

  async function requireAuthenticatedUser() {
    const client = state.client;

    if (!client) {
      throw new Error(
        "MEI One could not connect to the payment service. Please refresh and try again."
      );
    }

    const { data, error } = await client.auth.getSession();

    if (error) {
      throw new Error("Unable to verify your login session. Please sign in again.");
    }

    const session = data && data.session;

    if (!session || !session.access_token || !session.user) {
      throw new Error("Please sign in to your MEI One account before placing an order.");
    }

    return session;
  }

  async function createMarketplaceOrder(items) {
    const client = state.client;

    const address = String(elements.address?.value || "").trim();
    const deliveryPhone = String(elements.deliveryPhone?.value || "").trim();
    const notes = String(elements.notes?.value || "").trim();

    if (address.length < 8) {
      throw new Error("Please enter a complete delivery address.");
    }

    if (!deliveryPhone) {
      throw new Error("Please enter your delivery contact number.");
    }

    const { data, error } = await client.rpc(CONFIG.createOrderRpc, {
      p_items: items,
      p_delivery_address: address,
      p_delivery_phone: deliveryPhone,
      p_customer_notes: notes || null
    });

    if (error) {
      throw new Error(
        error.message || "Your order could not be created. Please try again."
      );
    }

    if (!data || data.success !== true) {
      throw new Error(
        data?.message || "The order service did not confirm order creation."
      );
    }

    const order = data.order || data;

    if (!order.id) {
      throw new Error(
        "The order service returned no order ID. Please contact MEI One support before retrying."
      );
    }

    savePendingOrder(order);
    return order;
  }

  async function invokeEdgeFunction(functionName, body) {
    const client = state.client;

    const { data: sessionData, error: sessionError } =
      await client.auth.getSession();

    if (sessionError || !sessionData?.session?.access_token) {
      throw new Error("Your login session has expired. Please sign in again.");
    }

    const { data, error } = await client.functions.invoke(functionName, {
      body
    });

    if (error) {
      let detail = "";

      try {
        if (error.context && typeof error.context.json === "function") {
          const responseBody = await error.context.json();
          detail = responseBody?.message || responseBody?.error || "";
        }
      } catch {
        // Use the standard error message below.
      }

      throw new Error(
        detail ||
        error.message ||
        "The payment service could not be reached. Please check your order status before trying again."
      );
    }

    if (!data) {
      throw new Error("The payment service returned an empty response.");
    }

    return data;
  }

  async function getPaymentStatus(orderId) {
    return await invokeEdgeFunction(CONFIG.statusFunction, {
      order_id: orderId
    });
  }

  function paymentStatusValue(result) {
    return String(
      result?.payment?.status ||
      result?.payment?.latest_attempt_status ||
      "unpaid"
    ).toLowerCase();
  }

  function isPaid(result) {
    return (
      paymentStatusValue(result) === "paid" &&
      result?.payment?.reconciliation_required !== true &&
      result?.payment?.order_payment_status === "paid"
    );
  }

  function clearCartAfterVerifiedPayment() {
    try {
      localStorage.removeItem(CONFIG.cartKey);
    } catch {
      // The order remains paid even if local cart cleanup fails.
    }

    const count = getElement("cartCount");
    const cartItems = getElement("cartItems");
    const subtotal = getElement("cartSubtotal");

    if (count) count.textContent = "0";
    if (cartItems) cartItems.textContent = "Your cart is empty.";
    if (subtotal) subtotal.textContent = "KES 0";

    if (elements.cartMessage) {
      elements.cartMessage.textContent = "Payment confirmed.";
    }

    clearPendingOrder();
  }

  function showPaidResult(result) {
    const receipt = result?.payment?.receipt_number;
    const orderNumber =
      result?.order?.order_number ||
      state.orderNumber ||
      "Your order";

    showPaymentStatus(
      "Payment confirmed. Your MEI One order is paid.",
      "success"
    );

    showReference(
      receipt
        ? "M-Pesa receipt: " + receipt
        : "Order: " + orderNumber
    );

    showNotice(
      "Thank you. Your payment has been verified and your order is confirmed.",
      "success"
    );

    clearCartAfterVerifiedPayment();

    setBusy(false, "Payment confirmed");

    const ordersLink = document.createElement("a");
    ordersLink.href = "marketplace-orders.html";
    ordersLink.textContent = "View my orders";
    ordersLink.className = "primary full";
    ordersLink.style.display = "block";
    ordersLink.style.textAlign = "center";
    ordersLink.style.marginTop = "12px";

    if (elements.form && !elements.form.querySelector("[data-view-orders]")) {
      ordersLink.dataset.viewOrders = "true";
      elements.form.appendChild(ordersLink);
    }
  }

  async function pollPayment(orderId) {
    if (state.polling) return;

    state.polling = true;
    const startedAt = Date.now();

    showPaymentStatus(
      "M-Pesa request sent. Check your phone and enter your M-Pesa PIN to authorize payment.",
      "pending"
    );

    setBusy(true, "Waiting for M-Pesa confirmation…");

    try {
      while (Date.now() - startedAt < CONFIG.maxPollDurationMs) {
        await new Promise(resolve =>
          setTimeout(resolve, CONFIG.pollIntervalMs)
        );

        const result = await getPaymentStatus(orderId);

        if (isPaid(result)) {
          showPaidResult(result);
          return;
        }

        const payment = result?.payment || {};
        const status = paymentStatusValue(result);

        if (payment.reconciliation_required === true) {
          showPaymentStatus(
            "Your payment needs additional verification. Do not pay again. Please contact MEI One support and quote your order number.",
            "warning"
          );

          showNotice(
            "Payment verification is in progress. Your order has not been marked as paid.",
            "warning"
          );

          setBusy(false);
          return;
        }

        if (
          status === "failed" ||
          status === "cancelled" ||
          status === "refunded"
        ) {
          showPaymentStatus(
            payment.message ||
            "The M-Pesa payment was not completed. You can retry if the payment service allows it.",
            "error"
          );

          showNotice(
            "Your order has not been confirmed as paid.",
            "warning"
          );

          setBusy(false);
          return;
        }

        if (status === "paid") {
          showPaymentStatus(
            "Payment received but order confirmation is still being reconciled. Please do not make another payment.",
            "warning"
          );

          setBusy(false);
          return;
        }

        if (payment.message) {
          showPaymentStatus(payment.message, "pending");
        }
      }

      showPaymentStatus(
        "We have not yet received final payment confirmation. Do not make another payment. You can check your order status under My Orders.",
        "warning"
      );

      showNotice(
        "Payment confirmation is taking longer than expected. Your order remains available for status checking.",
        "warning"
      );

      setBusy(false);

    } catch (error) {
      console.error("[MEI Marketplace] Payment status check failed:", error);

      showPaymentStatus(
        "We could not retrieve the latest payment status. Do not pay again until you have checked your order.",
        "warning"
      );

      showNotice(error.message, "warning");
      setBusy(false);

    } finally {
      state.polling = false;
    }
  }

  async function initiateStkPush(orderId, phone) {
    showPaymentStatus(
      "Connecting to Safaricom M-Pesa…",
      "pending"
    );

    setBusy(true, "Sending M-Pesa request…");

    const result = await invokeEdgeFunction(CONFIG.stkFunction, {
      order_id: orderId,
      phone
    });

    if (result.success !== true) {
      throw new Error(
        result.message || "Safaricom did not accept the payment request."
      );
    }

    state.paymentStarted = true;

    if (result.order_number) {
      state.orderNumber = result.order_number;
    }

    showPaymentStatus(
      result.message ||
      "M-Pesa payment request sent. Check your phone and enter your PIN.",
      "pending"
    );

    if (result.order_number || result.amount) {
      const details = [];

      if (result.order_number) {
        details.push("Order: " + result.order_number);
      }

      if (result.amount) {
        details.push(
          "Amount: " + result.currency + " " +
          Number(result.amount).toLocaleString("en-KE")
        );
      }

      showReference(details.join(" · "));
    }

    await pollPayment(orderId);
  }

  async function checkExistingOrder(orderId) {
    const result = await getPaymentStatus(orderId);

    if (isPaid(result)) {
      showPaidResult(result);
      return "paid";
    }

    const payment = result?.payment || {};
    const status = paymentStatusValue(result);

    if (payment.reconciliation_required === true || status === "processing") {
      showPaymentStatus(
        "A payment attempt is already being processed. Please do not initiate another payment.",
        "pending"
      );

      await pollPayment(orderId);
      return "processing";
    }

    if (status === "paid") {
      showPaymentStatus(
        "Payment received. Order confirmation is being reconciled. Please do not pay again.",
        "warning"
      );
      return "processing";
    }

    if (
      status === "failed" ||
      status === "cancelled" ||
      status === "unpaid" ||
      status === "pending"
    ) {
      if (payment.can_retry === false) {
        throw new Error(
          payment.message ||
          "This order cannot currently accept another payment attempt. Please contact MEI One support."
        );
      }

      return "retry";
    }

    throw new Error(
      payment.message ||
      "The existing order status could not be confirmed. Please check My Orders before continuing."
    );
  }

  async function handleCheckout() {
    if (state.submitting) return;

    state.submitting = true;
    setBusy(true, "Preparing checkout…");

    if (elements.notice) elements.notice.hidden = true;
    if (elements.paymentStatus) elements.paymentStatus.hidden = true;
    if (elements.paymentReference) elements.paymentReference.hidden = true;

    try {
      state.client = getClient();

      if (!state.client) {
        throw new Error(
          "Supabase is not initialised. Please refresh the marketplace page."
        );
      }

      await requireAuthenticatedUser();

      if (elements.paymentMethod?.value !== "mpesa") {
        throw new Error("Please select M-Pesa as your payment method.");
      }

      const phone = normalisePhone(elements.paymentPhone?.value);

      let orderId = state.orderId;

      if (orderId) {
        const existingState = await checkExistingOrder(orderId);

        if (existingState === "paid" || existingState === "processing") {
          return;
        }
      } else {
        const items = readCart();

        showNotice("Creating your marketplace order…", "info");

        const order = await createMarketplaceOrder(items);
        orderId = order.id;

        showNotice(
          "Order created. Connecting to M-Pesa…",
          "info"
        );
      }

      await initiateStkPush(orderId, phone);

    } catch (error) {
      console.error("[MEI Marketplace] Checkout error:", error);

      showNotice(
        error.message || "Checkout could not be completed.",
        "error"
      );

      showPaymentStatus(
        "Payment has not been confirmed. Check your order status before trying again.",
        "warning"
      );

      setBusy(false);

    } finally {
      state.submitting = false;

      if (!state.polling && elements.submit?.textContent !== "Payment confirmed") {
        elements.submit.disabled = false;
        elements.submit.removeAttribute("aria-busy");
      }
    }
  }

  function installCheckoutInterceptor() {
    if (!elements.form) {
      console.error("[MEI Marketplace] checkoutForm was not found.");
      return;
    }

    /*
     * Document capture runs before the form's own capture listener.
     * This prevents the previous marketplace-checkout.js handler from
     * creating a second order.
     */
    document.addEventListener(
      "submit",
      event => {
        if (event.target !== elements.form) return;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        handleCheckout();
      },
      true
    );
  }

  function installPaymentPhoneAssist() {
    if (!elements.paymentPhone) return;

    elements.paymentPhone.addEventListener("blur", () => {
      const value = elements.paymentPhone.value.trim();

      if (!value) return;

      try {
        elements.paymentPhone.value = normalisePhone(value);
      } catch {
        // Leave the user's input unchanged; validation occurs at checkout.
      }
    });
  }

  function initialise() {
    getElements();

    if (!elements.form) {
      console.error(
        "[MEI Marketplace] Checkout form not found. Check marketplace.html."
      );
      return;
    }

    state.client = getClient();
    restorePendingOrder();

    installCheckoutInterceptor();
    installPaymentPhoneAssist();

    if (state.orderId) {
      showPaymentStatus(
        "A previous order is awaiting payment confirmation. Submit checkout to check its status before creating another order.",
        "info"
      );
    }

    console.info("[MEI Marketplace] M-Pesa checkout integration initialised.");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialise, { once: true });
  } else {
    initialise();
  }

})();
