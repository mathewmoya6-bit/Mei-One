
/* ============================================================
   MEI ONE MARKETPLACE
   File: public/js/marketplace-commerce.js

   Connects:
   - marketplace_products
   - marketplace_shops
   - marketplace_product_images
   - marketplace_wholesale_prices

   Uses the existing shared Supabase client.
   Does not expose service-role credentials.
   Does not create unpaid orders without secure checkout.
   ============================================================ */

(function () {
  "use strict";

  const CONFIG = {
    currency: "KES",
    maxProducts: 200,
    cartStorageKey: "mei_one_marketplace_cart_v1"
  };

  const db =
    window.MEI_SUPABASE ||
    window.supabaseClient ||
    window.MEISupabase;

  const $ = (id) => document.getElementById(id);

  const departmentFilters = {
    "building-construction": "building|construction",
    "hardware-tools": "hardware|tools",
    "electrical": "electrical",
    "electronics": "electronics|appliances",
    "fashion-clothing": "fashion|apparel|clothing|uniform",
    "home-living": "home|living|furniture",
    "stationery-books": "bookshop|stationery|school supplies|books",
    "agriculture": "agriculture|farm",
    "auto-spares": "auto|spares|accessories|vehicle tyres|vehicle tires|tyres|tires|tyre|tire"
  };

  const requestedDepartment = new URLSearchParams(window.location.search)
    .get("department") || "";

  const state = {
    products: [],
    shops: [],
    images: {},
    wholesalePrices: {},
    cart: loadCart(),
    category: departmentFilters[requestedDepartment] || "",
    department: departmentFilters[requestedDepartment] ? requestedDepartment : "",
    search: "",
    sort: "newest",
    loading: false
  };

  /* ----------------------------------------------------------
     SAFE HELPERS
  ---------------------------------------------------------- */

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;"
    })[char]);
  }

  function safeImageURL(value) {
    if (!value) return "";

    try {
      const url = new URL(value, window.location.origin);

      if (url.protocol !== "https:" &&
          url.origin !== window.location.origin) {
        return "";
      }

      return url.href;
    } catch (_) {
      return "";
    }
  }

  function money(value) {
    const amount = Number(value || 0);

    return new Intl.NumberFormat("en-KE", {
      style: "currency",
      currency: CONFIG.currency,
      maximumFractionDigits: 2
    }).format(amount);
  }

  function toast(message) {
    const element = $("toast");

    if (!element) {
      console.info(message);
      return;
    }

    element.textContent = message;
    element.classList.add("show");

    window.clearTimeout(toast.timer);

    toast.timer = window.setTimeout(() => {
      element.classList.remove("show");
    }, 2600);
  }

  function setState(message) {
    const element = $("catalogState");
    if (element) element.textContent = message;
  }

  function loadCart() {
    try {
      const raw = localStorage.getItem(CONFIG.cartStorageKey);
      const parsed = JSON.parse(raw || "[]");

      if (!Array.isArray(parsed)) return [];

      return parsed
        .filter(item =>
          item &&
          typeof item.product_id === "string" &&
          Number.isInteger(Number(item.quantity)) &&
          Number(item.quantity) > 0
        )
        .map(item => ({
          product_id: item.product_id,
          quantity: Number(item.quantity)
        }));
    } catch (_) {
      return [];
    }
  }

  function saveCart() {
    try {
      localStorage.setItem(
        CONFIG.cartStorageKey,
        JSON.stringify(state.cart)
      );
    } catch (error) {
      console.error("Could not save marketplace cart:", error);
      toast("Your browser could not save the cart.");
    }
  }

  function quoteLink(product) {
    const subject = `MEI One quote request: ${product.product_name}`;
    const body = [
      "Hello MEI One,",
      "",
      "Please confirm the current supplier price, availability and delivery cost for:",
      `Product: ${product.product_name}`,
      `Category: ${displayCategory(product.category)}`,
      `Shop: ${getShop(product.shop_id)?.shop_name || "MEI One Store"}`,
      "",
      "Quantity required:",
      "Delivery town/county:",
      "",
      "Thank you."
    ].join("\n");
    return `mailto:info@meipressgroup.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  function getProduct(productId) {
    return state.products.find(
      product => product.id === productId
    );
  }

  function getShop(shopId) {
    return state.shops.find(shop => shop.id === shopId);
  }

  function displayCategory(value) {
    const raw = String(value || "").trim();
    const category = raw.toLowerCase();
    if (["bookshop", "school supplies", "stationery"].includes(category)) return "Stationery & Books";
    if (["building & construction", "building and construction"].includes(category)) return "Building Materials & Construction";
    if (["clothing & uniforms", "apparel", "fashion"].includes(category)) return "Fashion & Clothing";
    if (["electronics", "electronics and appliances"].includes(category)) return "Electronics & Appliances";
    if (category === "agriculture") return "Agriculture & Farm Supplies";
    if (["vehicle tyres", "vehicle tires", "tyres", "tires", "tyre", "tire"].includes(category)) return "Auto Spares & Accessories · Vehicle Tyres";
    if (["auto spares", "automotive"].includes(category)) return "Auto Spares & Accessories";
    if (category === "hardware") return "Hardware & Tools";
    return raw || "Marketplace";
  }

  function getProductImage(productId) {
    const images = state.images[productId] || [];

    const primary = images.find(image => image.is_primary);

    return safeImageURL(
      primary?.image_url || images[0]?.image_url || ""
    );
  }

  function getWholesalePrice(productId, quantity) {
    const tiers = (state.wholesalePrices[productId] || [])
      .filter(tier =>
        quantity >= Number(tier.minimum_quantity) &&
        (
          tier.maximum_quantity === null ||
          quantity <= Number(tier.maximum_quantity)
        )
      )
      .sort((a, b) =>
        Number(b.minimum_quantity) - Number(a.minimum_quantity)
      );

    return tiers.length
      ? Number(tiers[0].price_per_unit)
      : null;
  }

  function getUnitPrice(product, quantity) {
    const wholesale = getWholesalePrice(product.id, quantity);

    if (wholesale !== null) return wholesale;

    return Number(product.retail_price || 0);
  }

  function getCartDetails() {
    return state.cart
      .map(item => {
        const product = getProduct(item.product_id);

        if (!product) return null;

        const quantity = Number(item.quantity);
        const unitPrice = getUnitPrice(product, quantity);

        return {
          product,
          quantity,
          unitPrice,
          lineTotal: unitPrice * quantity
        };
      })
      .filter(Boolean);
  }

  function getCartSubtotal() {
    return getCartDetails().reduce(
      (total, item) => total + item.lineTotal,
      0
    );
  }

  /* ----------------------------------------------------------
     LOAD SUPABASE DATA
  ---------------------------------------------------------- */

  async function loadCatalogue() {
    if (!db || typeof db.from !== "function") {
      setState(
        "Marketplace connection unavailable. Check config.js and Supabase loading."
      );
      return;
    }

    state.loading = true;
    setState("Loading products from MEI One…");

    try {
      const { data: products, error: productError } = await db
        .from("marketplace_products")
        .select("*")
        .eq("product_status", "active")
        .order("created_at", { ascending: false })
        .limit(CONFIG.maxProducts);

      if (productError) throw productError;

      const productRows = products || [];

      if (!productRows.length) {
        state.products = [];
        state.shops = [];
        state.images = {};
        state.wholesalePrices = {};

        renderProducts();
        setState("No products are currently available. Please check again soon.");
        return;
      }

      const shopIds = [
        ...new Set(productRows.map(product => product.shop_id))
      ];

      const productIds = productRows.map(product => product.id);

      const [
        shopResult,
        imageResult,
        wholesaleResult
      ] = await Promise.all([
        db.from("marketplace_shops")
          .select("id,shop_name,slug,shop_type,status,county,town")
          .in("id", shopIds)
          .eq("status", "approved"),

        db.from("marketplace_product_images")
          .select("id,product_id,image_url,is_primary,display_order")
          .in("product_id", productIds)
          .order("display_order", { ascending: true }),

        db.from("marketplace_wholesale_prices")
          .select("id,product_id,minimum_quantity,maximum_quantity,price_per_unit")
          .in("product_id", productIds)
          .order("minimum_quantity", { ascending: true })
      ]);

      if (shopResult.error) throw shopResult.error;
      if (imageResult.error) throw imageResult.error;
      if (wholesaleResult.error) throw wholesaleResult.error;

      state.shops = shopResult.data || [];

      const approvedShopIds = new Set(
        state.shops.map(shop => shop.id)
      );

      // Only show products belonging to approved shops.
      state.products = productRows.filter(product =>
        approvedShopIds.has(product.shop_id)
      );

      state.images = {};
      (imageResult.data || []).forEach(image => {
        if (!state.images[image.product_id]) {
          state.images[image.product_id] = [];
        }

        state.images[image.product_id].push(image);
      });

      state.wholesalePrices = {};
      (wholesaleResult.data || []).forEach(tier => {
        if (!state.wholesalePrices[tier.product_id]) {
          state.wholesalePrices[tier.product_id] = [];
        }

        state.wholesalePrices[tier.product_id].push(tier);
      });

      // Remove products that are no longer available.
      state.cart = state.cart.filter(item => {
        const product = getProduct(item.product_id);

        return product &&
          (
            product.allow_backorders === true ||
            Number(product.stock_quantity) > 0
          );
      });

      saveCart();
      renderProducts();
      renderCart();

      if (!state.products.length) {
        setState("No approved products are currently available.");
      } else {
        setState("");
      }

    } catch (error) {
      console.error("Marketplace catalogue error:", error);

      setState(
        "We could not load products. Please refresh the page or try again later."
      );

    } finally {
      state.loading = false;
    }
  }

  /* ----------------------------------------------------------
     PRODUCT FILTERING AND SORTING
  ---------------------------------------------------------- */

  function getVisibleProducts() {
    let products = [...state.products];

    if (state.category) {
      const selectedTerms = state.category
        .split("|")
        .map(term => term.trim().toLowerCase())
        .filter(Boolean);

      products = products.filter(product => {
        const category = String(product.category || "").toLowerCase();
        return selectedTerms.some(term => category.includes(term));
      });
    }

    if (state.search) {
      const term = state.search.toLowerCase();

      products = products.filter(product => {
        const shop = getShop(product.shop_id);

        return [
          product.product_name,
          product.description,
          product.category,
          product.sku,
          shop?.shop_name
        ].some(value =>
          String(value || "").toLowerCase().includes(term)
        );
      });
    }

    switch (state.sort) {
      case "price-asc":
        products.sort((a, b) =>
          Number(a.retail_price || 0) -
          Number(b.retail_price || 0)
        );
        break;

      case "price-desc":
        products.sort((a, b) =>
          Number(b.retail_price || 0) -
          Number(a.retail_price || 0)
        );
        break;

      case "name":
        products.sort((a, b) =>
          a.product_name.localeCompare(b.product_name)
        );
        break;

      default:
        products.sort((a, b) =>
          new Date(b.created_at) - new Date(a.created_at)
        );
    }

    return products;
  }

  /* ----------------------------------------------------------
     RENDER PRODUCT CARDS
  ---------------------------------------------------------- */

  function renderProducts() {
    const grid = $("productGrid");
    if (!grid) return;

    const products = getVisibleProducts();

    const resultCount = $("resultCount");

    if (resultCount) {
      resultCount.textContent =
        `${products.length} product${products.length === 1 ? "" : "s"} available`;
    }

    if (!products.length) {
      grid.innerHTML = "";
      setState(
        state.products.length
          ? "No matching products. Try another search or category."
          : "No products are currently listed."
      );
      return;
    }

    setState("");

    grid.innerHTML = products.map(product => {
      const shop = getShop(product.shop_id);
      const image = getProductImage(product.id);
      const hasPrice = product.retail_price !== null && product.retail_price !== undefined && Number(product.retail_price) > 0;
      const price = hasPrice ? Number(product.retail_price) : null;
      const marketReference = Number(product.supplier_reference_price) > 0
        ? `<div class="product-unit market-reference">Market reference: ${money(product.supplier_reference_price)} · ${escapeHTML(product.supplier_name || "supplier listing")} (not a confirmed selling price)</div>`
        : "";
      const available = Number(product.stock_quantity || 0);

      const imageMarkup = image
        ? `<img src="${escapeHTML(image)}"
             alt="${escapeHTML(product.product_name)}"
             loading="lazy"
             onerror="this.style.display='none'">`
        : `<span class="product-placeholder">📦</span>`;

      return `
        <article class="product-card"
          data-product-id="${escapeHTML(product.id)}">

          <div class="product-image">
            ${imageMarkup}
            ${product.wholesale_enabled
              ? '<span class="product-tag">WHOLESALE</span>'
              : ""}
          </div>

          <div class="product-content">
            <div class="product-shop">
              ${escapeHTML(shop?.shop_name || "MEI One Seller")}
            </div>

            <h3 class="product-name">
              ${escapeHTML(product.product_name)}
            </h3>

            <div class="product-price">
              ${hasPrice ? money(price) : "Price on request"}
            </div>
            ${marketReference}

            <div class="product-unit">
              Per ${escapeHTML(product.unit || "piece")}
              ${product.wholesale_enabled
                ? " · Bulk pricing available"
                : ""}
            </div>

            <div class="product-unit">
              ${product.quote_only
                ? "Supplier availability to be confirmed"
                : product.allow_backorders
                  ? "Available to order"
                  : available > 0
                    ? `${available} in stock`
                    : "Out of stock"}
            </div>

            <div class="product-actions">
              <button type="button"
                data-action="details"
                data-id="${escapeHTML(product.id)}">
                Details
              </button>

              ${hasPrice
                ? `<button type="button" class="add-cart" data-action="add" data-id="${escapeHTML(product.id)}" ${!product.allow_backorders && available < 1 ? "disabled" : ""}>Add to cart</button>`
                : `<a class="add-cart" href="${quoteLink(product)}">Request quote</a>`}
            </div>
          </div>
        </article>
      `;
    }).join("");
  }

  /* ----------------------------------------------------------
     PRODUCT DETAILS
  ---------------------------------------------------------- */

  function showProductDetails(productId) {
    const product = getProduct(productId);
    const container = $("productDetail");
    const modal = $("productModal");

    if (!product || !container || !modal) return;

    const shop = getShop(product.shop_id);
    const image = getProductImage(product.id);
    const marketReference = Number(product.supplier_reference_price) > 0
      ? `<p class="market-reference">Market reference: <strong>${money(product.supplier_reference_price)}</strong> from ${escapeHTML(product.supplier_name || "supplier listing")}. This is an indicative supplier listing, not MEI One's confirmed selling price. Confirm specification, availability, delivery and final price before ordering.</p>`
      : "";

    container.innerHTML = `
      <div class="product-detail-layout">
        <div>
          ${image
            ? `<img class="product-detail-image"
                 src="${escapeHTML(image)}"
                 alt="${escapeHTML(product.product_name)}">`
            : `<div class="product-detail-image"
                 style="display:grid;place-items:center;font-size:65px">
                 📦
               </div>`}
        </div>

        <div class="product-detail-info">
          <p class="eyebrow">
            ${escapeHTML(displayCategory(product.category))}
          </p>

          <h2>${escapeHTML(product.product_name)}</h2>

          <p>${escapeHTML(shop?.shop_name || "MEI One Seller")}</p>

          <div class="product-price">
            ${product.retail_price !== null && Number(product.retail_price) > 0 ? money(product.retail_price) : "Price on request"}
          </div>
          ${marketReference}

          <p>
            ${escapeHTML(product.description || "Product details available on request.")}
          </p>

          <p>
            Unit: ${escapeHTML(product.unit || "piece")}
          </p>

          <p>
            ${product.quote_only
              ? "Supplier availability and delivery are confirmed when you request a quote."
              : product.allow_backorders
                ? "Available to order"
                : `${Number(product.stock_quantity)} units in stock`}
          </p>

          ${product.wholesale_enabled
            ? "<p>Wholesale pricing is available for qualifying quantities.</p>"
            : ""}

          ${product.retail_price !== null && Number(product.retail_price) > 0
            ? `<button class="primary full" type="button" data-action="add" data-id="${escapeHTML(product.id)}" ${!product.allow_backorders && Number(product.stock_quantity) < 1 ? "disabled" : ""}>Add to cart</button>`
            : `<a class="primary full" href="${quoteLink(product)}">Request supplier quote</a>`}
        </div>
      </div>
    `;

    modal.hidden = false;
    document.body.classList.add("modal-open");
  }

  function closeProductDetails() {
    const modal = $("productModal");

    if (modal) modal.hidden = true;

    document.body.classList.remove("modal-open");
  }

  /* ----------------------------------------------------------
     CART OPERATIONS
  ---------------------------------------------------------- */

  function addToCart(productId) {
    const product = getProduct(productId);

    if (!product) {
      toast("Product is no longer available.");
      return;
    }

    const existing = state.cart.find(
      item => item.product_id === productId
    );

    const currentQuantity = existing
      ? existing.quantity
      : 0;

    const nextQuantity = currentQuantity + 1;

    if (
      !product.allow_backorders &&
      nextQuantity > Number(product.stock_quantity)
    ) {
      toast("There is not enough stock available.");
      return;
    }

    if (existing) {
      existing.quantity = nextQuantity;
    } else {
      state.cart.push({
        product_id: productId,
        quantity: 1
      });
    }

    saveCart();
    renderCart();
    toast("Product added to your cart.");
  }

  function updateQuantity(productId, change) {
    const item = state.cart.find(
      cartItem => cartItem.product_id === productId
    );

    const product = getProduct(productId);

    if (!item || !product) return;

    const nextQuantity = item.quantity + change;

    if (nextQuantity < 1) {
      removeFromCart(productId);
      return;
    }

    if (
      !product.allow_backorders &&
      nextQuantity > Number(product.stock_quantity)
    ) {
      toast("You cannot add more than the available stock.");
      return;
    }

    item.quantity = nextQuantity;

    saveCart();
    renderCart();
  }

  function removeFromCart(productId) {
    state.cart = state.cart.filter(
      item => item.product_id !== productId
    );

    saveCart();
    renderCart();
    toast("Product removed from cart.");
  }

  function renderCart() {
    const container = $("cartItems");
    const countElement = $("cartCount");
    const subtotalElement = $("cartSubtotal");
    const checkoutTotal = $("checkoutTotal");

    const details = getCartDetails();

    const count = details.reduce(
      (total, item) => total + item.quantity,
      0
    );

    const subtotal = getCartSubtotal();

    if (countElement) countElement.textContent = count;

    if (subtotalElement) {
      subtotalElement.textContent = money(subtotal);
    }

    if (checkoutTotal) {
      checkoutTotal.textContent = money(subtotal);
    }

    if (!container) return;

    if (!details.length) {
      container.innerHTML = `
        <div class="cart-empty">
          <div style="font-size:40px">🛒</div>
          <h3>Your cart is empty</h3>
          <p>Explore the marketplace and add products.</p>
        </div>
      `;
      return;
    }

    container.innerHTML = details.map(item => {
      const image = getProductImage(item.product.id);

      return `
        <div class="cart-item">
          ${image
            ? `<img src="${escapeHTML(image)}"
                 alt="${escapeHTML(item.product.product_name)}">`
            : `<div class="cart-placeholder"
                 style="display:grid;place-items:center">📦</div>`}

          <div>
            <h4>${escapeHTML(item.product.product_name)}</h4>
            <p>${money(item.unitPrice)} each</p>

            <div class="quantity-control">
              <button type="button"
                data-action="decrease"
                data-id="${escapeHTML(item.product.id)}"
                aria-label="Decrease quantity">−</button>

              <strong>${item.quantity}</strong>

              <button type="button"
                data-action="increase"
                data-id="${escapeHTML(item.product.id)}"
                aria-label="Increase quantity">+</button>
            </div>
          </div>

          <div>
            <strong>${money(item.lineTotal)}</strong>
            <br>
            <button type="button"
              class="remove-item"
              data-action="remove"
              data-id="${escapeHTML(item.product.id)}">
              Remove
            </button>
          </div>
        </div>
      `;
    }).join("");
  }

  /* ----------------------------------------------------------
     CART DRAWER
  ---------------------------------------------------------- */

  function openCart() {
    const drawer = $("cartDrawer");
    const backdrop = $("cartBackdrop");

    if (!drawer || !backdrop) return;

    drawer.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");
    backdrop.hidden = false;

    document.body.classList.add("drawer-open");
  }

  function closeCart() {
    const drawer = $("cartDrawer");
    const backdrop = $("cartBackdrop");

    if (!drawer || !backdrop) return;

    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
    backdrop.hidden = true;

    document.body.classList.remove("drawer-open");
  }

  /* ----------------------------------------------------------
     CHECKOUT PREPARATION
  ---------------------------------------------------------- */

  function openCheckout() {
    if (!state.cart.length) {
      toast("Your cart is empty.");
      return;
    }

    const details = getCartDetails();

    if (!details.length) {
      toast("Your cart contains unavailable products.");
      return;
    }

    // Current database structure has one shop per order.
    const shopIds = new Set(
      details.map(item => item.product.shop_id)
    );

    if (shopIds.size > 1) {
      const message = $("cartMessage");

      if (message) {
        message.textContent =
          "Your basket contains products from multiple shops. Multi-shop checkout must be enabled in the secure order engine before you can place this order.";
      }

      toast("Multi-shop checkout is not yet enabled.");
      return;
    }

    const modal = $("checkoutModal");

    if (!modal) return;

    const notice = $("checkoutNotice");

    if (notice) {
      notice.className = "notice";
      notice.textContent =
        "Enter your delivery details and M-Pesa number to place your order securely.";
    }

    renderCart();

    modal.hidden = false;
    document.body.classList.add("modal-open");
    closeCart();
  }

  function closeCheckout() {
    const modal = $("checkoutModal");

    if (modal) modal.hidden = true;

    document.body.classList.remove("modal-open");
  }

  async function handleCheckout(event) {
    event.preventDefault();

    const notice = $("checkoutNotice");

    if (notice) {
      notice.className = "notice error";
      notice.textContent =
        "Checkout is currently disabled. No payment has been taken and no order has been created. The secure server-side checkout function must be installed first.";
    }

    toast("Checkout is not activated yet.");
  }

  /* ----------------------------------------------------------
     EVENT HANDLERS
  ---------------------------------------------------------- */

  function bindEvents() {
    $("searchForm")?.addEventListener("submit", event => {
      event.preventDefault();

      state.search = $("searchInput")?.value.trim() || "";
      renderProducts();
    });

    $("searchInput")?.addEventListener("input", event => {
      state.search = event.target.value.trim();
      renderProducts();
    });

    $("sortSelect")?.addEventListener("change", event => {
      state.sort = event.target.value;
      renderProducts();
    });

    $("categories")?.addEventListener("click", event => {
      const button = event.target.closest("[data-category]");

      if (!button) return;

      state.category = button.dataset.category || "";
      state.department = button.dataset.department || "";

      const url = new URL(window.location.href);
      if (state.department) {
        url.searchParams.set("department", state.department);
      } else {
        url.searchParams.delete("department");
      }
      window.history.replaceState({}, "", url);

      document.querySelectorAll(".category").forEach(element => {
        element.classList.toggle("active", element === button);
      });

      renderProducts();
    });

    $("productGrid")?.addEventListener("click", event => {
      const button = event.target.closest("[data-action]");

      if (!button) return;

      const productId = button.dataset.id;

      if (button.dataset.action === "add") {
        addToCart(productId);
      }

      if (button.dataset.action === "details") {
        showProductDetails(productId);
      }
    });

    $("productDetail")?.addEventListener("click", event => {
      const button = event.target.closest("[data-action]");

      if (!button) return;

      if (button.dataset.action === "add") {
        addToCart(button.dataset.id);
        closeProductDetails();
      }
    });

    $("cartItems")?.addEventListener("click", event => {
      const button = event.target.closest("[data-action]");

      if (!button) return;

      const id = button.dataset.id;

      switch (button.dataset.action) {
        case "increase":
          updateQuantity(id, 1);
          break;

        case "decrease":
          updateQuantity(id, -1);
          break;

        case "remove":
          removeFromCart(id);
          break;
      }
    });

    $("cartOpen")?.addEventListener("click", openCart);
    $("cartClose")?.addEventListener("click", closeCart);
    $("cartBackdrop")?.addEventListener("click", closeCart);

    $("checkoutOpen")?.addEventListener("click", openCheckout);

    $("checkoutForm")?.addEventListener(
      "submit",
      handleCheckout
    );

    document.querySelectorAll("[data-close-checkout]")
      .forEach(button => {
        button.addEventListener("click", closeCheckout);
      });

    document.querySelectorAll("[data-close-product]")
      .forEach(button => {
        button.addEventListener("click", closeProductDetails);
      });

    $("checkoutModal")?.addEventListener("click", event => {
      if (event.target === $("checkoutModal")) {
        closeCheckout();
      }
    });

    $("productModal")?.addEventListener("click", event => {
      if (event.target === $("productModal")) {
        closeProductDetails();
      }
    });

    document.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        closeCart();
        closeCheckout();
        closeProductDetails();
      }
    });
  }

  /* ----------------------------------------------------------
     INITIALISE
  ---------------------------------------------------------- */

  async function initialise() {
    const year = $("year");

    if (year) {
      year.textContent = new Date().getFullYear();
    }

    bindEvents();

    document.querySelectorAll(".category").forEach(button => {
      button.classList.toggle(
        "active",
        (button.dataset.department || "") === state.department
      );
    });

    renderCart();
    await loadCatalogue();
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
