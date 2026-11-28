
/**
 * MEI ONE MARKETPLACE — GROUPED CHECKOUT + M-PESA
 * File: public/js/marketplace-mpesa.js
 *
 * One checkout -> one M-Pesa payment -> one child order per seller.
 * Cart clears only after server confirms payment as PAID.
 */
(() => {
  "use strict";

  const CONFIG = Object.freeze({
    cartKey: "mei_one_marketplace_cart_v1",
    pendingKey: "mei_one_marketplace_pending_order_v1",
    createFunction: "marketplace-checkout-create",
    stkFunction: "marketplace-mpesa-stkpush",
    statusFunction: "marketplace-mpesa-status",
    ordersPage: "marketplace-orders.html",
    pollAttempts: 24,
    pollDelayMs: 4000
  });

  const elements = {
    form: document.getElementById("checkoutForm"),
    deliveryAddress: document.getElementById("deliveryAddress"),
    deliveryPhone: document.getElementById("deliveryPhone"),
    paymentPhone: document.getElementById("paymentPhone"),
    paymentMethod: document.getElementById("paymentMethod"),
    notes: document.getElementById("orderNotes"),
    status: document.getElementById("mpesaPaymentStatus"),
    reference: document.getElementById("mpesaPaymentReference"),
    notice: document.getElementById("checkoutNotice"),
    submit: document.getElementById("placeOrder")
  };

  let busy = false;
  let sb = null;

  function getSupabase() {
    const candidates = [
      window.MEI_SUPABASE,
      window.supabaseClient,
      window.sb
    ];

    for (const candidate of candidates) {
      if (candidate && candidate.auth && candidate.functions) {
        return candidate;
      }
    }
    return null;
  }

  function setMessage(target, message, type = "info") {
    if (!target) return;
    target.textContent = message;
    target.dataset.state = type;
    target.setAttribute("role", "status");
  }

  function setNotice(message, type = "info") {
    setMessage(elements.notice, message, type);
  }

  function setPaymentStatus(message, type = "info") {
    setMessage(elements.status, message, type);
  }

  function setBusy(value) {
    busy = Boolean(value);

    if (elements.submit) {
      elements.submit.disabled = busy;
      elements.submit.setAttribute("aria-busy", String(busy));

      if (busy) {
        elements.submit.dataset.originalText =
          elements.submit.dataset.originalText ||
          elements.submit.textContent;

        elements.submit.textContent = "Please wait...";
      } else if (elements.submit.dataset.originalText) {
        elements.submit.textContent =
          elements.submit.dataset.originalText;
      }
    }
  }

  function parseJson(value) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  function readPending() {
    const raw = sessionStorage.getItem(CONFIG.pendingKey);
    if (!raw) return null;

    const parsed = parseJson(raw);

    if (parsed && typeof parsed === "object") {
      return parsed;
    }

    if (typeof raw === "string" && raw.length > 20) {
      return {
        checkoutId: raw,
        clientRequestId: null
      };
    }

    return null;
  }

  function savePending(value) {
    sessionStorage.setItem(
      CONFIG.pendingKey,
      JSON.stringify(value)
    );
  }

  function clearPending() {
    sessionStorage.removeItem(CONFIG.pendingKey);
  }

  function readCart() {
    const raw =
      localStorage.getItem(CONFIG.cartKey) ||
      sessionStorage.getItem(CONFIG.cartKey);

    if (!raw) return [];

    const parsed = parseJson(raw);

    const source = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.items)
        ? parsed.items
        : Array.isArray(parsed?.cart)
          ? parsed.cart
          : Array.isArray(parsed?.cartItems)
            ? parsed.cartItems
            : [];

    return source.map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }

      const productId =
        item.product_id ||
        item.productId ||
        item.product?.id ||
        item.id;

      const quantity = Number(
        item.quantity ?? item.qty ?? item.count ?? 1
      );

      if (
        typeof productId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId) ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1
      ) {
        return null;
      }

      return {
        product_id: productId,
        quantity
      };
    }).filter(Boolean);
  }

  function clearCartAfterVerifiedPayment() {
    localStorage.removeItem(CONFIG.cartKey);
    sessionStorage.removeItem(CONFIG.cartKey);

    window.dispatchEvent(
      new CustomEvent("mei:marketplace-cart-updated")
    );
  }

  function normalizePhone(value) {
    let digits = String(value || "").replace(/\D/g, "");

    if (digits.startsWith("0") && digits.length === 10) {
      digits = "254" + digits.slice(1);
    } else if (
      (digits.startsWith("7") || digits.startsWith("1")) &&
      digits.length === 9
    ) {
      digits = "254" + digits;
    }

    return /^254[17]\d{8}$/.test(digits)
      ? digits
      : null;
  }

  function getErrorMessage(error, fallback) {
    if (!error) return fallback;

    if (
      typeof error.message === "string" &&
      error.message
    ) {
      return error.message;
    }

    return fallback;
  }

  async function invokeFunction(name, body) {
    const client = sb || getSupabase();

    if (!client) {
      throw new Error(
        "MEI One Supabase client is not available."
      );
    }

    const { data, error } = await client.functions.invoke(
      name,
      { body }
    );

    if (error) {
      let detail =
        error.message || "The server request failed.";

      if (error.context instanceof Response) {
        try {
          const payload =
            await error.context.clone().json();

          detail =
            payload.error ||
            payload.message ||
            detail;
        } catch {
          // Keep generic error.
        }
      }

      throw new Error(detail);
    }

    return data;
  }

  async function requireSession() {
    const client = sb || getSupabase();

    if (!client) {
      throw new Error(
        "MEI One Supabase client is not available."
      );
    }

    const { data, error } =
      await client.auth.getSession();

    if (error) {
      throw new Error(
        error.message || "Unable to verify your login."
      );
    }

    if (!data?.session?.user) {
      throw new Error(
        "Please sign in before placing your order."
      );
    }

    return data.session.user;
  }

  async function getCheckoutStatus(checkoutId) {
    return invokeFunction(
      CONFIG.statusFunction,
      { checkout_id: checkoutId }
    );
  }

  async function handleVerifiedPaid(checkoutId, data) {
    clearCartAfterVerifiedPayment();
    clearPending();

    const receipt =
      data?.payment?.transaction_reference;

    if (elements.reference) {
      elements.reference.textContent = receipt
        ? "M-Pesa receipt: " + receipt
        : "Checkout: " + checkoutId;
    }

    setPaymentStatus(
      "Payment confirmed. Your seller orders have been created.",
      "success"
    );

    setNotice(
      "Payment received successfully. Redirecting to your orders...",
      "success"
    );

    window.setTimeout(() => {
      window.location.href =
        CONFIG.ordersPage +
        "?checkout_id=" +
        encodeURIComponent(checkoutId);
    }, 1800);
  }

  async function pollPayment(checkoutId) {
    for (
      let attempt = 0;
      attempt < CONFIG.pollAttempts;
      attempt += 1
    ) {
      await new Promise((resolve) =>
        window.setTimeout(resolve, CONFIG.pollDelayMs)
      );

      let result;

      try {
        result = await getCheckoutStatus(checkoutId);
      } catch (error) {
        console.warn(
          "[MEI Marketplace] Status check failed:",
          error
        );
        continue;
      }

      if (!result?.success || !result.checkout) {
        continue;
      }

      const paymentStatus = String(
        result.checkout.payment_status || ""
      ).toLowerCase();

      if (paymentStatus === "paid") {
        await handleVerifiedPaid(checkoutId, result);
        return "paid";
      }

      if (
        paymentStatus === "failed" ||
        paymentStatus === "cancelled"
      ) {
        clearPending();

        setPaymentStatus(
          "The payment was not completed. Your cart is still saved.",
          "error"
        );

        setNotice(
          "Payment was not completed. No order has been marked as paid.",
          "error"
        );

        return "failed";
      }

      setPaymentStatus(
        "Waiting for Safaricom payment confirmation. Do not submit another payment.",
        "pending"
      );
    }

    setPaymentStatus(
      "Payment is still being checked. Your cart has been kept.",
      "pending"
    );

    setNotice(
      "We have not yet received final confirmation from Safaricom. Please do not pay again until the status is checked.",
      "warning"
    );

    return "pending";
  }

  async function createCheckout(items, requestId) {
    return invokeFunction(
      CONFIG.createFunction,
      {
        items,
        delivery_address:
          elements.deliveryAddress?.value.trim() || "",
        delivery_phone:
          elements.deliveryPhone?.value.trim() || "",
        customer_notes:
          elements.notes?.value.trim() || null,
        client_request_id: requestId
      }
    );
  }

  async function startStkPush(checkoutId, phone) {
    return invokeFunction(
      CONFIG.stkFunction,
      {
        checkout_id: checkoutId,
        phone
      }
    );
  }

  async function handleCheckout() {
    if (busy) return;

    setBusy(true);

    try {
      await requireSession();

      if (
        elements.paymentMethod &&
        String(elements.paymentMethod.value).toLowerCase() !== "mpesa"
      ) {
        throw new Error(
          "M-Pesa is the only enabled payment method."
        );
      }

      const address =
        elements.deliveryAddress?.value.trim() || "";

      const deliveryPhone =
        elements.deliveryPhone?.value.trim() || "";

      const paymentPhone = normalizePhone(
        elements.paymentPhone?.value.trim() ||
        deliveryPhone
      );

      if (!address) {
        throw new Error("Enter your delivery address.");
      }

      if (!deliveryPhone) {
        throw new Error("Enter your delivery phone number.");
      }

      if (!paymentPhone) {
        throw new Error(
          "Enter a valid Kenyan M-Pesa number, for example 07XXXXXXXX."
        );
      }

      let pending = readPending();

      if (pending?.checkoutId) {
        const current =
          await getCheckoutStatus(pending.checkoutId);

        const status = String(
          current?.checkout?.payment_status || ""
        ).toLowerCase();

        if (status === "paid") {
          await handleVerifiedPaid(
            pending.checkoutId,
            current
          );
          return;
        }

        if (status === "processing") {
          setPaymentStatus(
            "A payment prompt is already in progress. Checking confirmation...",
            "pending"
          );

          await pollPayment(pending.checkoutId);
          return;
        }

        if (
          status === "failed" ||
          status === "cancelled"
        ) {
          clearPending();
          pending = null;
        }

        if (status === "pending") {
          const stk = await startStkPush(
            pending.checkoutId,
            paymentPhone
          );

          if (stk?.success) {
            if (elements.reference) {
              elements.reference.textContent =
                "Checkout reference: " +
                pending.checkoutId;
            }

            setPaymentStatus(
              stk.customer_message ||
              "Payment prompt sent. Enter your M-Pesa PIN.",
              "pending"
            );

            await pollPayment(pending.checkoutId);
            return;
          }

          if (
            stk?.code === "STK_OUTCOME_UNCERTAIN" ||
            stk?.code === "PAYMENT_ALREADY_PROCESSING"
          ) {
            setPaymentStatus(
              stk.error ||
              "Payment request is being reconciled.",
              "pending"
            );

            await pollPayment(pending.checkoutId);
            return;
          }

          if (
            stk?.code === "CHECKOUT_EXPIRED_OR_CLOSED"
          ) {
            clearPending();
            pending = null;
          } else {
            if (
              stk?.code === "STK_REQUEST_REJECTED"
            ) {
              clearPending();
            }

            throw new Error(
              stk?.error ||
              "Unable to start M-Pesa payment."
            );
          }
        }
      }

      const items = readCart();

      if (!items.length) {
        throw new Error(
          "Your cart is empty or contains an invalid product. Refresh the cart and try again."
        );
      }

      const requestId =
        pending?.clientRequestId ||
        crypto.randomUUID();

      pending = {
        clientRequestId: requestId,
        checkoutId: null,
        createdAt: new Date().toISOString()
      };

      savePending(pending);

      setPaymentStatus(
        "Validating products and creating seller orders...",
        "pending"
      );

      const checkout = await createCheckout(
        items,
        requestId
      );

      if (
        !checkout?.success ||
        !checkout.checkout_id
      ) {
        throw new Error(
          checkout?.error ||
          "The server could not create your checkout."
        );
      }

      pending.checkoutId = checkout.checkout_id;
      pending.paymentId = checkout.payment_id || null;

      savePending(pending);

      if (elements.reference) {
        elements.reference.textContent =
          "Checkout reference: " +
          checkout.checkout_id;
      }

      setPaymentStatus(
        "Checkout created. Sending M-Pesa payment request...",
        "pending"
      );

      const stk = await startStkPush(
        checkout.checkout_id,
        paymentPhone
      );

      if (stk?.success) {
        setPaymentStatus(
          stk.customer_message ||
          "Payment prompt sent. Enter your M-Pesa PIN.",
          "pending"
        );

        setNotice(
          "One payment will cover all seller orders in this checkout.",
          "info"
        );

        await pollPayment(checkout.checkout_id);
        return;
      }

      if (
        stk?.code === "STK_OUTCOME_UNCERTAIN" ||
        stk?.code === "PAYMENT_ALREADY_PROCESSING"
      ) {
        setPaymentStatus(
          stk.error ||
          "The payment request outcome is being checked.",
          "pending"
        );

        await pollPayment(checkout.checkout_id);
        return;
      }

      if (stk?.code === "STK_REQUEST_REJECTED") {
        clearPending();
      }

      throw new Error(
        stk?.error ||
        "Safaricom could not start the payment prompt."
      );

    } catch (error) {
      console.error(
        "[MEI Marketplace] Checkout error:",
        error
      );

      setPaymentStatus(
        getErrorMessage(
          error,
          "Checkout could not be completed."
        ),
        "error"
      );

      setNotice(
        getErrorMessage(
          error,
          "Please review your details and try again."
        ),
        "error"
      );

    } finally {
      setBusy(false);
    }
  }

  function installCheckoutHandler() {
    if (!elements.form) {
      console.warn(
        "[MEI Marketplace] checkoutForm was not found."
      );
      return;
    }

    if (window.__MEI_GROUPED_CHECKOUT_HANDLER_INSTALLED) {
      return;
    }

    window.__MEI_GROUPED_CHECKOUT_HANDLER_INSTALLED = true;

    document.addEventListener(
      "submit",
      (event) => {
        if (event.target !== elements.form) return;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        handleCheckout();
      },
      true
    );
  }

  async function resumePendingCheckout() {
    const pending = readPending();

    if (!pending?.checkoutId) return;

    try {
      const result =
        await getCheckoutStatus(pending.checkoutId);

      if (!result?.success || !result.checkout) {
        return;
      }

      const status = String(
        result.checkout.payment_status || ""
      ).toLowerCase();

      if (status === "paid") {
        await handleVerifiedPaid(
          pending.checkoutId,
          result
        );
      } else if (status === "processing") {
        setPaymentStatus(
          "A payment is awaiting Safaricom confirmation. Checking status...",
          "pending"
        );

        await pollPayment(pending.checkoutId);
      } else if (
        status === "failed" ||
        status === "cancelled"
      ) {
        clearPending();

        setPaymentStatus(
          "The previous payment was not completed. Your cart is still available.",
          "error"
        );
      }

    } catch (error) {
      console.warn(
        "[MEI Marketplace] Could not resume checkout:",
        error
      );
    }
  }

  function boot() {
    sb = getSupabase();

    if (!sb) {
      setNotice(
        "MEI One could not load its Supabase client. Refresh the page and check js/config.js and js/supabase.js.",
        "error"
      );
      return;
    }

    installCheckoutHandler();
    resumePendingCheckout();

    console.info(
      "[MEI Marketplace] Grouped checkout is active. " +
      "One payment covers all seller orders."
    );
  }

  window.MEI_MARKETPLACE_MPESA = Object.freeze({
    refreshStatus: async () => {
      const pending = readPending();

      if (!pending?.checkoutId) return null;

      return getCheckoutStatus(pending.checkoutId);
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      boot,
      { once: true }
    );
  } else {
    boot();
  }
})();
