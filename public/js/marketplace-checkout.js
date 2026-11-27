
/*
 * MEI ONE MARKETPLACE — SECURE CHECKOUT BRIDGE
 * File: public/js/marketplace-checkout.js
 *
 * Integrates the existing marketplace-commerce.js cart
 * with the database RPC:
 *
 *   mei_create_marketplace_order
 *
 * Cart storage:
 *   mei_one_marketplace_cart_v1
 *
 * Expected cart format:
 *   {
 *     "PRODUCT_UUID": { "qty": 2 },
 *     "ANOTHER_PRODUCT_UUID": { "qty": 1 }
 *   }
 *
 * The database calculates prices, validates stock and
 * creates the order. The browser never supplies prices.
 */

(() => {
  "use strict";

  const CART_KEY = "mei_one_marketplace_cart_v1";
  const RPC_NAME = "mei_create_marketplace_order";
  const ORDERS_PAGE = "marketplace-orders.html";

  let supabase = null;
  let submitting = false;

  const $ = (id) => document.getElementById(id);

  function getClient() {
    return (
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null
    );
  }

  function showNotice(message, type = "error") {
    const notice = $("checkoutNotice");

    if (!notice) {
      window.alert(message);
      return;
    }

    notice.textContent = message;
    notice.className = `notice ${type}`;
    notice.hidden = false;
    notice.setAttribute(
      "role",
      type === "error" ? "alert" : "status"
    );
  }

  function clearNotice() {
    const notice = $("checkoutNotice");

    if (!notice) return;

    notice.textContent = "";
    notice.className = "notice";
    notice.hidden = false;
  }

  function setButtonState(isBusy) {
    const button = $("placeOrder");

    if (!button) return;

    button.disabled = isBusy;
    button.textContent = isBusy
      ? "Creating your order..."
      : "Place order";
  }

  function readCart() {
    let stored;

    try {
      stored = JSON.parse(
        localStorage.getItem(CART_KEY) || "{}"
      );
    } catch (error) {
      console.error("Invalid marketplace cart:", error);
      throw new Error(
        "Your shopping cart could not be read. Please refresh the page."
      );
    }

    if (
      !stored ||
      typeof stored !== "object" ||
      Array.isArray(stored)
    ) {
      throw new Error("Your shopping cart is invalid.");
    }

    return stored;
  }

  function getOrderItems() {
    const cart = readCart();

    const items = Object.entries(cart).map(
      ([productId, item]) => {
        const quantity = Number(item?.qty);

        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId)
        ) {
          throw new Error(
            "A product in your cart has an invalid identifier."
          );
        }

        if (
          !Number.isSafeInteger(quantity) ||
          quantity < 1 ||
          quantity > 10000
        ) {
          throw new Error(
            "A product in your cart has an invalid quantity."
          );
        }

        return {
          product_id: productId,
          quantity
        };
      }
    );

    if (!items.length) {
      throw new Error(
        "Your shopping cart is empty. Add products before checkout."
      );
    }

    return items;
  }

  function validateDeliveryDetails() {
    const address = $("deliveryAddress")?.value?.trim() || "";
    const phone = $("deliveryPhone")?.value?.trim() || "";
    const notes = $("orderNotes")?.value?.trim() || "";

    if (address.length < 8 || address.length > 1000) {
      throw new Error(
        "Please enter a complete delivery address."
      );
    }

    if (phone.length < 7 || phone.length > 30) {
      throw new Error(
        "Please enter a valid delivery phone number."
      );
    }

    if (notes.length > 1000) {
      throw new Error(
        "Order notes cannot exceed 1,000 characters."
      );
    }

    return {
      address,
      phone,
      notes: notes || null
    };
  }

  function safeText(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      })[character]
    );
  }

  function displaySuccess(order) {
    const notice = $("checkoutNotice");

    const orderNumber =
      order?.order_number ||
      order?.id ||
      "Order created";

    const total = Number(order?.total_amount);

    const totalText = Number.isFinite(total)
      ? new Intl.NumberFormat("en-KE", {
          style: "currency",
          currency: order?.currency || "KES"
        }).format(total)
      : "Confirmed in your order details";

    if (notice) {
      notice.className = "notice success";
      notice.hidden = false;
      notice.setAttribute("role", "status");

      notice.innerHTML = `
        <strong>Your order has been created successfully.</strong>
        <p>Order number: ${safeText(orderNumber)}</p>
        <p>Order total: ${safeText(totalText)}</p>
        <p>Payment status: Awaiting payment.</p>
        <a href="${ORDERS_PAGE}">View your orders</a>
      `;
    }

    const button = $("placeOrder");

    if (button) {
      button.disabled = true;
      button.textContent = "Order created";
    }

    const form = $("checkoutForm");

    if (form) {
      form.reset();
    }

    /*
     * Notify other MEI One components.
     */
    window.dispatchEvent(
      new CustomEvent("mei:cart-updated", {
        detail: { items: [] }
      })
    );

    window.dispatchEvent(
      new CustomEvent("mei:order-created", {
        detail: {
          orderId: order?.id || null,
          orderNumber
        }
      })
    );

    /*
     * The order is saved. Navigate to order history
     * after allowing the customer to see confirmation.
     */
    window.setTimeout(() => {
      window.location.href = ORDERS_PAGE;
    }, 2500);
  }

  async function submitSecureOrder(event) {
    /*
     * This handler is attached in capture mode.
     * It prevents the older File 3 checkout handler
     * from submitting a second order.
     */
    event.preventDefault();
    event.stopImmediatePropagation();

    if (submitting) return;

    submitting = true;
    clearNotice();
    setButtonState(true);

    try {
      if (!supabase) {
        throw new Error(
          "Marketplace connection is unavailable. Please refresh and try again."
        );
      }

      const { data: authData, error: authError } =
        await supabase.auth.getUser();

      if (authError) {
        throw authError;
      }

      if (!authData?.user) {
        window.location.href =
          "customer-signin.html?next=marketplace.html";
        return;
      }

      const items = getOrderItems();
      const delivery = validateDeliveryDetails();

      /*
       * Only product IDs, quantities and delivery details
       * are sent to the database.
       *
       * No browser prices, totals or payment status.
       */
      const rpcPayload = {
        p_items: items,
        p_delivery_address: delivery.address,
        p_delivery_phone: delivery.phone,
        p_customer_notes: delivery.notes
      };

      const { data, error } = await supabase.rpc(
        RPC_NAME,
        rpcPayload
      );

      if (error) {
        console.error("Order RPC error:", error);
        throw new Error(
          error.message ||
          "The order could not be created."
        );
      }

      let result = data;

      if (typeof result === "string") {
        try {
          result = JSON.parse(result);
        } catch {
          throw new Error(
            "The server returned an unreadable order response."
          );
        }
      }

      if (Array.isArray(result)) {
        result = result[0];
      }

      if (
        !result ||
        result.success !== true ||
        !result.order ||
        !result.order.id
      ) {
        throw new Error(
          result?.message ||
          "The server did not confirm order creation."
        );
      }

      /*
       * Clear the exact cart key used by File 3,
       * but only after confirmed server success.
       */
      localStorage.removeItem(CART_KEY);

      displaySuccess(result.order);

    } catch (error) {
      console.error("MEI One checkout:", error);

      showNotice(
        error?.message ||
        "We could not create your order. Please try again.",
        "error"
      );

      setButtonState(false);

    } finally {
      submitting = false;
    }
  }

  function initialise() {
    supabase = getClient();

    const form = $("checkoutForm");

    if (!form) {
      console.error(
        "MEI One checkout: checkoutForm was not found."
      );
      return;
    }

    if (!supabase) {
      showNotice(
        "Marketplace connection is unavailable. Please refresh the page.",
        "error"
      );
      return;
    }

    /*
     * Capture-phase listener runs before File 3's
     * existing normal submit listener.
     */
    form.addEventListener(
      "submit",
      submitSecureOrder,
      true
    );

    console.info(
      "MEI One secure checkout bridge initialised."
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
