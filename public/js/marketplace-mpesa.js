/*
 * MEI ONE MARKETPLACE — PYTHON BACKEND M-PESA CHECKOUT
 * All checkout/STK/status calls go to the Render FastAPI backend.
 * Supabase is used only for authenticated order creation via RPC.
 */
(() => {
  "use strict";

  const CONFIG = Object.freeze({
    cartKey: "mei_one_marketplace_cart_v1",
    pendingKey: "mei_one_marketplace_pending_order_v2",
    apiBase: "https://mei-one-backend.onrender.com",
    ordersPage: "marketplace-orders.html",
    pollAttempts: 24,
    pollDelayMs: 4000
  });

  const el = {
    form: document.getElementById("checkoutForm"),
    address: document.getElementById("deliveryAddress"),
    deliveryPhone: document.getElementById("deliveryPhone"),
    paymentPhone: document.getElementById("paymentPhone"),
    method: document.getElementById("paymentMethod"),
    notes: document.getElementById("orderNotes"),
    status: document.getElementById("mpesaPaymentStatus"),
    reference: document.getElementById("mpesaPaymentReference"),
    notice: document.getElementById("checkoutNotice"),
    submit: document.getElementById("placeOrder")
  };

  let busy = false;
  let supabase = null;

  function getClient() {
    return window.MEI_SUPABASE || window.supabaseClient || window.MEISupabase || null;
  }

  function setMessage(target, message, type) {
    if (!target) return;
    target.textContent = message;
    target.className = "notice " + (type || "info");
    target.hidden = false;
    target.setAttribute("role", type === "error" ? "alert" : "status");
  }

  function setBusy(value) {
    busy = Boolean(value);
    if (!el.submit) return;
    el.submit.disabled = busy;
    el.submit.setAttribute("aria-busy", String(busy));
    if (busy) {
      if (!el.submit.dataset.originalText) {
        el.submit.dataset.originalText = el.submit.textContent.trim();
      }
      el.submit.textContent = "Please wait...";
    } else {
      el.submit.textContent = el.submit.dataset.originalText || "Place order and pay with M-Pesa";
    }
  }

  function normalizePhone(value) {
    let digits = String(value || "").replace(/\D/g, "");
    if (digits.startsWith("0") && digits.length === 10) {
      digits = "254" + digits.slice(1);
    } else if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
      digits = "254" + digits;
    }
    return /^254[17]\d{8}$/.test(digits) ? digits : null;
  }

  function readCart() {
    let parsed;
    try {
      parsed = JSON.parse(localStorage.getItem(CONFIG.cartKey) || "[]");
    } catch (_) {
      throw new Error("Your cart could not be read. Refresh the page and try again.");
    }

    // marketplace-commerce.js stores [{product_id, quantity}].
    // Accept the older object format too, without trusting any client prices.
    let rows = [];
    if (Array.isArray(parsed)) {
      rows = parsed;
    } else if (parsed && typeof parsed === "object") {
      rows = Object.entries(parsed).map(([product_id, item]) => ({
        product_id,
        quantity: item && (item.quantity ?? item.qty)
      }));
    }

    const items = rows.map(item => {
      const productId = item && (item.product_id || item.productId || item.id);
      const quantity = Number(item && (item.quantity ?? item.qty ?? 1));
      if (
        typeof productId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId) ||
        !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000
      ) {
        throw new Error("A product or quantity in your cart is invalid. Refresh the cart.");
      }
      return { product_id: productId, quantity };
    });

    if (!items.length) throw new Error("Your cart is empty. Add products before checkout.");
    return items;
  }

  function readPending() {
    try {
      const value = JSON.parse(sessionStorage.getItem(CONFIG.pendingKey) || "null");
      return value && typeof value === "object" ? value : null;
    } catch (_) {
      return null;
    }
  }

  function savePending(value) {
    sessionStorage.setItem(CONFIG.pendingKey, JSON.stringify(value));
  }

  function clearPending() {
    sessionStorage.removeItem(CONFIG.pendingKey);
  }

  function clearCartAfterPaid() {
    localStorage.removeItem(CONFIG.cartKey);
    window.dispatchEvent(new CustomEvent("mei:cart-updated", { detail: { items: [] } }));
    window.dispatchEvent(new CustomEvent("mei:marketplace-cart-updated"));
  }

  async function requireSession() {
    if (!supabase) throw new Error("MEI One sign-in is unavailable. Refresh the page.");
    const result = await supabase.auth.getSession();
    if (result.error) throw new Error(result.error.message || "Unable to verify your sign-in.");
    const session = result.data && result.data.session;
    if (!session || !session.user || !session.access_token) {
      window.location.href = "customer-signin.html?next=marketplace.html";
      throw new Error("Please sign in before placing your order.");
    }
    return session;
  }

  async function apiPost(path, body, accessToken) {
    const response = await fetch(CONFIG.apiBase + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + accessToken,
        "Accept": "application/json"
      },
      body: JSON.stringify(body)
    });

    let payload = {};
    try { payload = await response.json(); } catch (_) {}

    if (!response.ok) {
      const error = new Error(
        payload.detail || payload.message || ("Checkout request failed (HTTP " + response.status + ").")
      );
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  async function createOrder(items, delivery) {
    const result = await supabase.rpc("mei_create_marketplace_order", {
      p_items: items,
      p_delivery_address: delivery.address,
      p_delivery_phone: delivery.phone,
      p_customer_notes: delivery.notes || null
    });
    if (result.error) {
      throw new Error(result.error.message || "The order could not be created.");
    }

    let data = result.data;
    if (typeof data === "string") {
      try { data = JSON.parse(data); } catch (_) {
        throw new Error("The order service returned an unreadable response.");
      }
    }
    if (Array.isArray(data)) data = data[0];
    if (!data || data.success !== true || !data.order || !data.order.id) {
      throw new Error((data && data.message) || "The server did not confirm order creation.");
    }
    return data.order;
  }

  async function getPaymentStatus(orderId, token) {
    return apiPost("/api/marketplace/payment-status", { checkout_id: orderId }, token);
  }

  async function startStk(orderId, phone, token) {
    return apiPost("/api/marketplace/stk-push", {
      checkout_id: orderId,
      phone_number: phone
    }, token);
  }

  async function markPaid(orderId, result) {
    clearCartAfterPaid();
    clearPending();
    const payment = result && result.payment ? result.payment : {};
    if (el.reference) {
      el.reference.textContent = payment.receipt_number
        ? "M-Pesa receipt: " + payment.receipt_number
        : "Order reference: " + orderId;
      el.reference.hidden = false;
    }
    setMessage(el.status, "Payment confirmed by Safaricom. Your order is paid.", "success");
    setMessage(el.notice, "Payment received successfully. Opening your orders...", "success");
    window.setTimeout(() => {
      window.location.href = CONFIG.ordersPage + "?order_id=" + encodeURIComponent(orderId);
    }, 1800);
  }

  async function pollStatus(orderId, token) {
    for (let i = 0; i < CONFIG.pollAttempts; i += 1) {
      await new Promise(resolve => window.setTimeout(resolve, CONFIG.pollDelayMs));
      let result;
      try {
        result = await getPaymentStatus(orderId, token);
      } catch (error) {
        console.warn("[MEI One] Payment status check failed:", error);
        continue;
      }

      const payment = result && result.payment ? result.payment : {};
      const status = String(payment.status || "").toLowerCase();

      if (status === "paid") {
        await markPaid(orderId, result);
        return "paid";
      }
      if (payment.reconciliation_required) {
        setMessage(el.status, "Payment needs manual verification. Do not pay again.", "warning");
        setMessage(el.notice, payment.message || "Contact MEI One support before making another payment.", "warning");
        return "reconciliation";
      }
      if (status === "failed" || status === "cancelled") {
        setMessage(el.status, "The payment was not completed. You can retry the same order.", "error");
        setMessage(el.notice, "Your order is still saved. Select Place order and pay again to retry this order; do not create a second order.", "warning");
        return "failed";
      }

      setMessage(el.status, "Waiting for Safaricom confirmation. Do not submit another payment.", "pending");
    }

    setMessage(el.status, "Payment is still being confirmed. Your order is saved; do not pay again.", "pending");
    setMessage(el.notice, "We have not yet received a final Safaricom result. Refresh or check your order status before retrying.", "warning");
    return "pending";
  }

  async function handleSubmit(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (busy) return;

    setBusy(true);
    try {
      const session = await requireSession();
      if (el.method && String(el.method.value).toLowerCase() !== "mpesa") {
        throw new Error("M-Pesa is the only enabled checkout method.");
      }

      const address = el.address ? el.address.value.trim() : "";
      const deliveryPhone = el.deliveryPhone ? el.deliveryPhone.value.trim() : "";
      const paymentPhone = normalizePhone(el.paymentPhone ? el.paymentPhone.value : deliveryPhone);
      const notes = el.notes ? el.notes.value.trim() : "";

      if (address.length < 8) throw new Error("Enter a complete delivery address.");
      if (deliveryPhone.length < 7) throw new Error("Enter a valid delivery contact number.");
      if (!paymentPhone) throw new Error("Enter a valid Kenyan M-Pesa number, e.g. 07XXXXXXXX.");
      if (notes.length > 1000) throw new Error("Order notes cannot exceed 1,000 characters.");

      let pending = readPending();
      let orderId = pending && (pending.checkoutId || pending.orderId);

      // Reuse an existing unpaid order after a page refresh or a declined STK.
      // If the saved browser reference is stale, verify ownership through the
      // signed-in customer's Supabase session before creating a replacement.
      if (orderId) {
        let current = null;
        try {
          current = await getPaymentStatus(orderId, session.access_token);
        } catch (statusError) {
          if (statusError.status !== 404) throw statusError;

          const owned = await supabase
            .from("marketplace_orders")
            .select("id,order_number,customer_user_id")
            .eq("id", orderId)
            .eq("customer_user_id", session.user.id)
            .maybeSingle();

          if (owned.error) {
            throw new Error("We could not verify the saved order. Please refresh My Orders or contact support; no replacement order was created.");
          }
          if (owned.data) {
            throw new Error("Your order exists, but the payment service cannot find it. Please contact MEI One support; no duplicate order was created.");
          }

          // The pending browser reference is stale or belongs to a different
          // signed-in account. No matching order exists for this customer.
          clearPending();
          pending = null;
          orderId = null;
        }

        if (orderId && current) {
          const payment = current && current.payment ? current.payment : {};
          if (String(payment.status || "").toLowerCase() === "paid") {
            await markPaid(orderId, current);
            return;
          }
          if (payment.reconciliation_required) {
            setMessage(el.status, payment.message || "Payment requires verification. Do not pay again.", "warning");
            return;
          }
          if (String(payment.status || "").toLowerCase() === "processing" ||
              (String(payment.status || "").toLowerCase() === "pending" && payment.can_retry === false)) {
            setMessage(el.status, "An M-Pesa request is already active. Checking its result; no duplicate prompt will be sent.", "pending");
            await pollStatus(orderId, session.access_token);
            return;
          }
        }
      }

      if (!orderId) {
        const items = readCart();
        // Product-to-shop ownership is enforced by the database RPC. The
        // database currently supports one seller per order.
        const order = await createOrder(items, {
          address,
          phone: deliveryPhone,
          notes
        });
        orderId = order.id;
        pending = { checkoutId: orderId, orderId, orderNumber: order.order_number, createdAt: new Date().toISOString() };
        savePending(pending);
      }

      setMessage(el.status, "Order saved. Sending M-Pesa payment request to " + paymentPhone + "...", "pending");
      if (el.reference) {
        el.reference.textContent = "Order reference: " + (pending.orderNumber || orderId);
        el.reference.hidden = false;
      }

      try {
        const stk = await startStk(orderId, paymentPhone, session.access_token);
        if (stk && stk.success) {
          setMessage(el.status, stk.message || "M-Pesa prompt sent. Check your phone and enter your PIN.", "pending");
          await pollStatus(orderId, session.access_token);
          return;
        }
      } catch (error) {
        if (error.status === 409 || error.status === 503) {
          // Existing attempt or uncertain Daraja outcome: never issue a second prompt.
          setMessage(el.status, error.message + " Checking the saved order status; do not retry yet.", "warning");
          await pollStatus(orderId, session.access_token);
          return;
        }
        if (error.status === 502) {
          setMessage(el.status, error.message + " You may retry this same order once the failure is confirmed.", "error");
          return;
        }
        throw error;
      }

    } catch (error) {
      console.error("[MEI One] Python checkout error:", error);
      setMessage(el.status, error.message || "Checkout could not be completed.", "error");
      setMessage(el.notice, error.message || "Please review your details and try again.", "error");
    } finally {
      setBusy(false);
    }
  }

  function boot() {
    supabase = getClient();
    if (!el.form) {
      console.error("[MEI One] Checkout form not found.");
      return;
    }
    if (!supabase) {
      setMessage(el.notice, "MEI One could not load the sign-in service. Refresh the page.", "error");
      return;
    }
    // Capture at document level so legacy form handlers cannot intercept
    // the submission or call the retired Edge Function checkout.
    document.addEventListener("submit", event => {
      if (event.target === el.form) handleSubmit(event);
    }, true);
    console.info("[MEI One] Python FastAPI marketplace checkout initialised.");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
