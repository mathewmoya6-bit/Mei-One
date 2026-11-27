
/**
 * MEI One Marketplace — Customer M-Pesa Checkout
 * File: public/js/marketplace-mpesa.js
 *
 * Responsibilities:
 * 1. Intercept marketplace checkout before the legacy checkout handler.
 * 2. Create an order through mei_create_marketplace_order.
 * 3. Initiate an authenticated M-Pesa STK Push.
 * 4. Redirect to the customer payment-status page after STK acceptance.
 * 5. Preserve the cart until payment is verified.
 *
 * No Daraja credentials or Supabase service-role key belong here.
 */

(() => {
  "use strict";

  const CONFIG = {
    cartKey: "mei_one_marketplace_cart_v1",
    pendingOrderKey: "mei_one_marketplace_pending_order_v1",
    stkFunction: "marketplace-mpesa-stkpush",
    statusFunction: "marketplace-mpesa-status",
    createOrderRpc: "mei_create_marketplace_order",
    paymentStatusPage: "marketplace-payment-status.html"
  };

  const state = {
    client: null,
    submitting: false,
    orderId: null,
    orderNumber: null
  };

  const elements = {};

  const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  /**
   * Adds payment feedback containers if the HTML does not yet contain them.
   */
  function ensurePaymentElements() {
    if (!elements.form) return;

    if (!elements.paymentStatus) {
      elements.paymentStatus = document.createElement("div");
      elements.paymentStatus.id = "mpesaPaymentStatus";
      elements.paymentStatus.className = "notice";
      elements.paymentStatus.setAttribute("role", "status");
      elements.paymentStatus.setAttribute("aria-live", "polite");
      elements.paymentStatus.hidden = true;

      if (elements.submit) {
        elements.submit.before(elements.paymentStatus);
      } else {
        elements.form.appendChild(elements.paymentStatus);
      }
    }

    if (!elements.paymentReference) {
      elements.paymentReference = document.createElement("p");
      elements.paymentReference.id = "mpesaPaymentReference";
      elements.paymentReference.className = "tiny muted";
      elements.paymentReference.hidden = true;

      elements.paymentStatus.after(elements.paymentReference);
    }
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

    elements.submit.textContent = label ||
      "Place order and pay with M-Pesa";
  }

  function normalisePhone(value) {
    let phone = String(value || "").replace(/\D/g, "");

    if (phone.startsWith("0") && phone.length === 10) {
      phone = "254" + phone.substring(1);
    } else if (
      (phone.startsWith("7") || phone.startsWith("1")) &&
      phone.length === 9
    ) {
      phone = "254" + phone;
    }

    if (!/^254[17]\d{8}$/.test(phone)) {
      throw new Error(
        "Enter a valid Kenyan M-Pesa number, for example 0712345678 or 254712345678."
      );
    }

    return phone;
  }

  function getPaymentPhone() {
    const value =
      elements.paymentPhone?.value ||
      elements.deliveryPhone?.value ||
      "";

    return normalisePhone(value);
  }

  function readCart() {
    let stored;

    try {
      stored = localStorage.getItem(CONFIG.cartKey);
    } catch {
      throw new Error("Your shopping cart could not be accessed.");
    }

    if (!stored) {
      throw new Error("Your shopping cart is empty.");
    }

    let cart;

    try {
      cart = JSON.parse(stored);
    } catch {
      throw new Error(
        "Your shopping cart data is invalid. Please refresh the page."
      );
    }

    if (!cart || typeof cart !== "object" || Array.isArray(cart)) {
      throw new Error("Your shopping cart is empty or invalid.");
    }

    const items = Object.entries(cart).map(([productId, item]) => {
      const quantity = Number(item && item.qty);

      if (
        !UUID_PATTERN.test(productId) ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1
      ) {
        throw new Error(
          "A product in your cart has invalid information."
        );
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
      // The current checkout can continue without session storage.
    }
  }

  function restorePendingOrder() {
    try {
      const raw = sessionStorage.getItem(CONFIG.pendingOrderKey);
      if (!raw) return;

      const saved = JSON.parse(raw);

      if (saved && UUID_PATTERN.test(saved.id)) {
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

    try {
      sessionStorage.removeItem(CONFIG.pendingOrderKey);
    } catch {
      // No further action is required.
    }
  }

  async function requireAuthenticatedUser() {
    if (!state.client) {
      throw new Error(
        "MEI One could not connect to the payment service. Please refresh the page."
      );
    }

    const { data, error } = await state.client.auth.getSession();

    if (error || !data?.session?.access_token || !data.session.user) {
      throw new Error(
        "Please sign in to your MEI One account before placing an order."
      );
    }

    return data.session;
  }

  async function createMarketplaceOrder(items) {
    const address = String(elements.address?.value || "").trim();
    const deliveryPhone = String(
      elements.deliveryPhone?.value || ""
    ).trim();
    const notes = String(elements.notes?.value || "").trim();

    if (address.length < 8) {
      throw new Error("Please enter a complete delivery address.");
    }

    if (!deliveryPhone) {
      throw new Error("Please enter your delivery contact number.");
    }

    const { data, error } = await state.client.rpc(
      CONFIG.createOrderRpc,
      {
        p_items: items,
        p_delivery_address: address,
        p_delivery_phone: deliveryPhone,
        p_customer_notes: notes || null
      }
    );

    if (error) {
      throw new Error(
        error.message ||
        "Your order could not be created. Please try again."
      );
    }

    if (!data || data.success !== true) {
      throw new Error(
        data?.message ||
        "The order service did not confirm order creation."
      );
    }

    const order = data.order || data;

    if (!order.id || !UUID_PATTERN.test(order.id)) {
      throw new Error(
        "The order service returned an invalid order reference. Contact MEI One support before retrying."
      );
    }

    savePendingOrder(order);
    return order;
  }

  async function invokeEdgeFunction(functionName, body) {
    await requireAuthenticatedUser();

    const { data, error } = await state.client.functions.invoke(
      functionName,
      { body }
    );

    if (error) {
      let detail = "";

      try {
        if (error.context && typeof error.context.json === "function") {
          const responseBody = await error.context.json();
          detail =
            responseBody?.message ||
            responseBody?.error ||
            "";
        }
      } catch {
        // Keep the standard error below.
      }

      throw new Error(
        detail ||
        error.message ||
        "The payment service could not be reached. Check your order status before trying again."
      );
    }

    if (!data) {
      throw new Error(
        "The payment service returned an empty response."
      );
    }

    return data;
  }

  async function getPaymentStatus(orderId) {
    return invokeEdgeFunction(
      CONFIG.statusFunction,
      { order_id: orderId }
    );
  }

  function getPaymentStatusValue(result) {
    return String(
      result?.payment?.status ||
      result?.payment?.latest_attempt_status ||
      "unpaid"
    ).toLowerCase();
  }

  function isVerifiedPaid(result) {
    const payment = result?.payment || {};

    return (
      getPaymentStatusValue(result) === "paid" &&
      payment.reconciliation_required !== true
    );
  }

  function paymentStatusUrl(orderId) {
    const url = new URL(
      CONFIG.paymentStatusPage,
      window.location.href
    );

    url.searchParams.set("order_id", orderId);

    return url.href;
  }

  function redirectToPaymentStatus(orderId) {
    if (!UUID_PATTERN.test(orderId)) {
      throw new Error("The order reference is invalid.");
    }

    window.location.assign(paymentStatusUrl(orderId));
  }

  function clearCartAfterVerifiedPayment() {
    try {
      localStorage.removeItem(CONFIG.cartKey);
    } catch {
      // Payment remains valid even if local cleanup fails.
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

  async function checkExistingOrder(orderId) {
    const result = await getPaymentStatus(orderId);
    const payment = result?.payment || {};
    const status = getPaymentStatusValue(result);

    if (isVerifiedPaid(result)) {
      clearCartAfterVerifiedPayment();

      showPaymentStatus(
        "Payment confirmed. Your order has been paid.",
        "success"
      );

      showReference(
        payment.receipt_number ||
        payment.transaction_reference ||
        state.orderNumber ||
        ""
      );

      setBusy(false, "Payment confirmed");
      showNotice(
        "Your payment is verified. You can view your order under My Orders.",
        "success"
      );

      return "paid";
    }

    if (payment.reconciliation_required === true || status === "processing") {
      showPaymentStatus(
        "An existing payment attempt is still being processed. Do not initiate another payment.",
        "warning"
      );

      redirectToPaymentStatus(orderId);
      return "processing";
    }

    if (status === "paid") {
      showPaymentStatus(
        "Payment received, but order confirmation is being reconciled. Do not pay again.",
        "warning"
      );

      redirectToPaymentStatus(orderId);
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
          "This order cannot currently accept another payment attempt. Contact MEI One support."
        );
      }

      return "retry";
    }

    redirectToPaymentStatus(orderId);
    return "processing";
  }

  async function initiateStkPush(orderId, phone) {
    showPaymentStatus(
      "Connecting to Safaricom M-Pesa…",
      "pending"
    );

    setBusy(true, "Sending M-Pesa request…");

    const result = await invokeEdgeFunction(
      CONFIG.stkFunction,
      {
        order_id: orderId,
        phone
      }
    );

    if (result.success !== true) {
      throw new Error(
        result.message ||
        "Safaricom did not confirm acceptance of the payment request."
      );
    }

    if (result.order_number) {
      state.orderNumber = result.order_number;
    }

    showPaymentStatus(
      result.message ||
      "M-Pesa request accepted. Check your phone and follow the Safaricom prompt.",
      "pending"
    );

    const details = [];

    if (result.order_number || state.orderNumber) {
      details.push(
        "Order: " + (result.order_number || state.orderNumber)
      );
    }

    if (result.amount !== undefined && result.amount !== null) {
      details.push(
        "Amount: " +
        (result.currency || "KES") +
        " " +
        Number(result.amount).toLocaleString("en-KE")
      );
    }

    showReference(details.join(" · "));

    /*
     * Do not clear the cart here.
     * The payment-status page will verify the payment through File 23.
     */
    redirectToPaymentStatus(orderId);
  }

  async function handleCheckout() {
    if (state.submitting) return;

    state.submitting = true;
    setBusy(true, "Preparing checkout…");

    if (elements.notice) elements.notice.hidden = true;
    if (elements.paymentStatus) elements.paymentStatus.hidden = true;
    if (elements.paymentReference) {
      elements.paymentReference.hidden = true;
    }

    try {
      state.client = getClient();

      if (!state.client) {
        throw new Error(
          "Supabase is not initialised. Please refresh the marketplace page."
        );
      }

      await requireAuthenticatedUser();

      /*
       * The supplied marketplace.html does not yet contain a payment
       * method selector. If one is added, only M-Pesa is accepted here.
       */
      if (
        elements.paymentMethod &&
        elements.paymentMethod.value !== "mpesa"
      ) {
        throw new Error("Please select M-Pesa as your payment method.");
      }

      const phone = getPaymentPhone();
      let orderId = state.orderId;

      if (orderId) {
        const existingState = await checkExistingOrder(orderId);

        if (
          existingState === "paid" ||
          existingState === "processing"
        ) {
          return;
        }
      } else {
        const items = readCart();

        showNotice(
          "Creating your marketplace order…",
          "info"
        );

        const order = await createMarketplaceOrder(items);
        orderId = order.id;

        showNotice(
          "Order created. Connecting to M-Pesa…",
          "info"
        );
      }

      await initiateStkPush(orderId, phone);

    } catch (error) {
      console.error(
        "[MEI Marketplace] Checkout error:",
        error
      );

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
    }
  }

  function installCheckoutInterceptor() {
    if (!elements.form) {
      console.error(
        "[MEI Marketplace] checkoutForm was not found."
      );
      return;
    }

    /*
     * Document capture intercepts the form before the legacy
     * marketplace-checkout.js submit handler can create another order.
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
    const phoneInput =
      elements.paymentPhone ||
      elements.deliveryPhone;

    if (!phoneInput) return;

    phoneInput.addEventListener("blur", () => {
      const value = phoneInput.value.trim();
      if (!value) return;

      try {
        phoneInput.value = normalisePhone(value);
      } catch {
        // Validation is repeated at checkout.
      }
    });
  }

  function initialise() {
    getElements();
    ensurePaymentElements();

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

      showReference(
        state.orderNumber
          ? "Existing order: " + state.orderNumber
          : "An existing order is awaiting payment verification."
      );
    }

    console.info(
      "[MEI Marketplace] M-Pesa checkout integration initialised."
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
