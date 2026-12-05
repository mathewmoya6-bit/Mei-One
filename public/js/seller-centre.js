
/**
 * MEI One — Seller Centre
 * File: public/js/seller-centre.js
 *
 * Uses existing Supabase client and marketplace tables.
 * Never exposes service-role credentials.
 *
 * Existing tables:
 *   marketplace_shops
 *   marketplace_products
 *   marketplace_product_images
 *   marketplace_wholesale_prices
 *
 * Storage:
 *   marketplace-images
 */

(() => {
  "use strict";

  const CONFIG = {
    imageBucket: "marketplace-images",
    maxImageBytes: 5 * 1024 * 1024,
    maxImagesPerSave: 8,
    allowedImageTypes: [
      "image/jpeg",
      "image/png",
      "image/webp"
    ]
  };

  const $ = (id) => document.getElementById(id);

  const db =
    window.MEI_SUPABASE ||
    window.supabaseClient ||
    window.MEISupabase;

  const state = {
    user: null,
    shops: [],
    shop: null,
    products: [],
    images: {},
    wholesale: {},
    editingProductId: null,
    saving: false
  };

  const elements = {
    notice: $("sellerNotice"),
    shopLoading: $("shopLoading"),
    shopSelector: $("shopSelector"),
    shopDetails: $("shopDetails"),
    noShop: $("noShop"),
    shopName: $("shopName"),
    shopDescription: $("shopDescription"),
    shopLocation: $("shopLocation"),
    shopType: $("shopType"),
    shopStatus: $("shopStatus"),
    shopApprovalMessage: $("shopApprovalMessage"),
    shopProfileForm: $("shopProfileForm"),
    shopProfileName: $("shopProfileName"),
    shopProfileEmail: $("shopProfileEmail"),
    shopProfilePhone: $("shopProfilePhone"),
    shopProfileCounty: $("shopProfileCounty"),
    shopProfileTown: $("shopProfileTown"),
    shopProfileAddress: $("shopProfileAddress"),
    shopDeliveryMethod: $("shopDeliveryMethod"),
    shopDeliveryAreas: $("shopDeliveryAreas"),
    shopProfileDescription: $("shopProfileDescription"),
    saveShopProfileButton: $("saveShopProfileButton"),

    statProducts: $("statProducts"),
    statActive: $("statActive"),
    statOutOfStock: $("statOutOfStock"),
    statPending: $("statPending"),

    addProductButton: $("addProductButton"),
    importProductsButton: $("importProductsButton"),
    importProductsFile: $("importProductsFile"),
    productRows: $("sellerProductRows"),
    productEmpty: $("productEmpty"),
    productSearch: $("productSearch"),
    productStatusFilter: $("productStatusFilter"),

    editor: $("productEditor"),
    editorTitle: $("productEditorTitle"),
    productForm: $("productForm"),
    productId: $("productId"),
    productName: $("productName"),
    productCategory: $("productCategory"),
    productSku: $("productSku"),
    productPrice: $("productPrice"),
    productStock: $("productStock"),
    productUnit: $("productUnit"),
    productStatus: $("productStatus"),
    productDescription: $("productDescription"),
    productImages: $("productImages"),
    allowBackorders: $("allowBackorders"),
    wholesaleEnabled: $("wholesaleEnabled"),
    wholesaleMinimum: $("wholesaleMinimum"),
    wholesalePrice: $("wholesalePrice"),
    saveProductButton: $("saveProductButton")
  };

  function showNotice(message, type = "info") {
    if (!elements.notice) return;

    elements.notice.textContent = message;
    elements.notice.className = `seller-notice show ${type}`;

    elements.notice.scrollIntoView({
      behavior: "smooth",
      block: "nearest"
    });
  }

  function clearNotice() {
    if (!elements.notice) return;

    elements.notice.textContent = "";
    elements.notice.className = "seller-notice";
  }

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]);
  }

  function money(value) {
    const amount = Number(value || 0);

    return new Intl.NumberFormat("en-KE", {
      style: "currency",
      currency: "KES",
      maximumFractionDigits: 2
    }).format(amount);
  }

  function slugify(value) {
    return String(value || "")
      .normalize("NFKD")
      .toLowerCase()
      .trim()
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  function makeSlug(name) {
    const suffix = crypto.randomUUID().slice(0, 8);
    return `${slugify(name) || "product"}-${suffix}`;
  }

  function setButtonBusy(button, busy, busyText = "Please wait...") {
    if (!button) return;

    if (busy) {
      button.dataset.originalText = button.textContent;
      button.textContent = busyText;
      button.disabled = true;
    } else {
      button.textContent =
        button.dataset.originalText || button.textContent;
      button.disabled = false;
    }
  }

  function setShopStatus(status) {
    if (!elements.shopStatus) return;

    const normalized = String(status || "unknown").toLowerCase();

    elements.shopStatus.textContent = normalized;
    elements.shopStatus.className =
      `seller-status ${escapeHTML(normalized)}`;
  }

  function resetEditor() {
    state.editingProductId = null;

    elements.productForm.reset();
    elements.productId.value = "";
    elements.productStatus.value = "draft";
    elements.productStock.value = "0";
    elements.wholesaleMinimum.value = "10";

    elements.editorTitle.textContent = "Add a product";
    elements.saveProductButton.textContent = "Save product";

    $("productImages").value = "";

    $("productEditor").classList.add("seller-hidden");
  }

  function openEditor() {
    clearNotice();

    if (!state.shop || state.shop.status !== "approved") {
      showNotice(
        "Your shop must be approved before you can list products.",
        "info"
      );
      return;
    }

    resetEditor();

    elements.editor.classList.remove("seller-hidden");

    elements.editor.scrollIntoView({
      behavior: "smooth",
      block: "start"
    });
  }

  function updateShopPanel(shop) {
    state.shop = shop;

    elements.shopLoading.classList.add("seller-hidden");

    if (!shop) {
      elements.noShop.classList.remove("seller-hidden");
      elements.shopDetails.classList.add("seller-hidden");
      elements.addProductButton.disabled = true;
      elements.importProductsButton.disabled = true;
      setShopStatus("not registered");
      return;
    }

    elements.noShop.classList.add("seller-hidden");
    elements.shopDetails.classList.remove("seller-hidden");

    elements.shopName.textContent = shop.shop_name || "Your shop";
    elements.shopDescription.textContent =
      shop.description || "No shop description has been added.";

    elements.shopLocation.textContent = [
      shop.town,
      shop.county
    ].filter(Boolean).join(", ") || "Location not supplied";

    elements.shopType.textContent =
      `Shop type: ${shop.shop_type || "Not specified"}`;

    elements.shopProfileName.value = shop.shop_name || "";
    elements.shopProfileEmail.value = shop.email || "info@meipressgroup.com";
    elements.shopProfilePhone.value = shop.phone || "";
    elements.shopProfileCounty.value = shop.county || "";
    elements.shopProfileTown.value = shop.town || "";
    elements.shopProfileAddress.value = shop.physical_address || "";
    elements.shopDeliveryMethod.value = shop.delivery_method || "";
    elements.shopDeliveryAreas.value = shop.delivery_areas || "";
    elements.shopProfileDescription.value = shop.description || "";

    setShopStatus(shop.status);

    if (shop.status === "approved") {
      elements.shopApprovalMessage.textContent =
        "Your shop is approved. You can manage your product listings.";

      elements.addProductButton.disabled = false;
      elements.importProductsButton.disabled = false;
      if (elements.saveShopProfileButton) {
        elements.saveShopProfileButton.disabled = false;
        elements.saveShopProfileButton.textContent = "Save storefront profile";
      }
    } else if (shop.status === "needs_correction") {
      elements.shopApprovalMessage.textContent =
        "MEI One has requested corrections: " +
        (shop.rejection_reason || "Review your shop details, make the required changes below and save to resubmit.");
      elements.addProductButton.disabled = true;
      elements.importProductsButton.disabled = true;
      if (elements.saveShopProfileButton) {
        elements.saveShopProfileButton.disabled = false;
        elements.saveShopProfileButton.textContent = "Correct and resubmit application";
      }
    } else if (shop.status === "awaiting_payment") {
      elements.shopApprovalMessage.textContent =
        "Your shop is awaiting the one-off setup payment. Check the registered phone for the M-Pesa prompt. Your shop will be approved automatically after payment verification.";
      elements.addProductButton.disabled = true;
      elements.importProductsButton.disabled = true;
      if (elements.saveShopProfileButton) elements.saveShopProfileButton.disabled = true;
    } else if (shop.status === "pending") {
      elements.shopApprovalMessage.textContent =
        "Your shop is awaiting MEI One verification. Product management is unavailable until approval.";
      elements.addProductButton.disabled = true;
      elements.importProductsButton.disabled = true;
      if (elements.saveShopProfileButton) {
        elements.saveShopProfileButton.disabled = true;
        elements.saveShopProfileButton.textContent = "Save storefront profile";
      }
    } else if (shop.status === "rejected") {
      elements.shopApprovalMessage.textContent =
        shop.rejection_reason
          ? `Your application was rejected: ${shop.rejection_reason}`
          : "Your shop application was rejected. Contact MEI One support for assistance.";

      elements.addProductButton.disabled = true;
      elements.importProductsButton.disabled = true;
    } else {
      elements.shopApprovalMessage.textContent =
        "Your shop is not currently approved for product management.";

      elements.addProductButton.disabled = true;
      elements.importProductsButton.disabled = true;
    }
  }

  async function loadCurrentUser() {
    if (!db) {
      throw new Error(
        "Supabase client not found. Check js/config.js and js/supabase.js."
      );
    }

    const { data, error } = await db.auth.getUser();

    if (error) throw error;

    if (!data?.user) {
      window.location.href = "customer-signin.html?next=seller-centre";
      return null;
    }

    state.user = data.user;
    const signInLink = $("sellerSignIn");
    const signOutLink = $("sellerSignOut");
    if (signInLink) signInLink.hidden = true;
    if (signOutLink) signOutLink.hidden = false;
    return data.user;
  }

  async function loadShop() {
    const { data, error } = await db
      .from("marketplace_shops")
      .select(`
        id,
        owner_user_id,
        shop_name,
        slug,
        shop_type,
        description,
        category,
        phone,
        email,
        county,
        town,
        physical_address,
        logo_url,
        status,
        rejection_reason,
        delivery_method,
        delivery_areas,
        created_at
      `)
      .eq("owner_user_id", state.user.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    state.shops = data || [];
    if (elements.shopSelector) {
      elements.shopSelector.innerHTML = state.shops.map(shop =>
        `<option value="${escapeHTML(shop.id)}">${escapeHTML(shop.shop_name)} — ${escapeHTML(shop.status)}</option>`
      ).join("");
      elements.shopSelector.classList.toggle("seller-hidden", state.shops.length < 2);
    }
    const shop = state.shops[0] || null;
    updateShopPanel(shop);
    return shop;
  }

  async function saveShopProfile(event) {
    event.preventDefault();
    clearNotice();

    if (!state.shop || !state.user ||
        state.shop.owner_user_id !== state.user.id) {
      showNotice("The signed-in account does not own this shop.", "error");
      return;
    }

    const correcting = state.shop.status === "needs_correction";
    if (state.shop.status !== "approved" && !correcting) {
      showNotice("This shop cannot be edited in its current review/payment state.", "error");
      return;
    }

    const name = elements.shopProfileName.value.trim();
    const email = elements.shopProfileEmail.value.trim();
    const phone = elements.shopProfilePhone.value.trim();
    const county = elements.shopProfileCounty.value.trim();
    const town = elements.shopProfileTown.value.trim();
    const address = elements.shopProfileAddress.value.trim();
    const deliveryMethod = elements.shopDeliveryMethod.value;
    const deliveryAreas = elements.shopDeliveryAreas.value.trim();
    const description = elements.shopProfileDescription.value.trim();

    if (!name || !email) {
      showNotice("Enter a public store name and a valid contact email.", "error");
      return;
    }

    const payload = {
      shop_name: name,
      slug: slugify(name),
      email,
      phone: phone || null,
      county: county || null,
      town: town || null,
      physical_address: address || null,
      delivery_method: deliveryMethod || null,
      delivery_areas: deliveryAreas || null,
      description: description || null,
      ...(correcting ? { status: "pending", rejection_reason: null } : {})
    };

    try {
      setButtonBusy(elements.saveShopProfileButton, true, "Saving profile...");
      const { data, error } = await db
        .from("marketplace_shops")
        .update(payload)
        .eq("id", state.shop.id)
        .eq("owner_user_id", state.user.id)
        .select("id,shop_name,slug,shop_type,description,category,phone,email,county,town,physical_address,logo_url,status,rejection_reason,delivery_method,delivery_areas,created_at,owner_user_id")
        .single();

      if (error) throw error;
      if (!data?.id) throw new Error("The storefront profile was not updated.");

      updateShopPanel(data);
      showNotice(correcting
        ? "Corrections submitted. Your shop is back in the review queue. The setup fee will be requested after the next approval review."
        : "Storefront profile saved. The public store name is now " + data.shop_name + ".", "success");
    } catch (error) {
      console.error("Storefront profile update failed:", error);
      showNotice(
        error.message || "Could not save the storefront profile. Check shop permissions and try again.",
        "error"
      );
    } finally {
      setButtonBusy(elements.saveShopProfileButton, false);
    }
  }

  async function loadProducts() {
    if (!state.shop || state.shop.status !== "approved") {
      state.products = [];
      state.images = {};
      state.wholesale = {};
      renderProducts();
      updateStats();
      return;
    }

    const { data, error } = await db
      .from("marketplace_products")
      .select(`
        id,
        shop_id,
        product_name,
        slug,
        description,
        category,
        sku,
        retail_price,
        wholesale_enabled,
        wholesale_min_quantity,
        stock_quantity,
        allow_backorders,
        unit,
        product_status,
        created_at,
        updated_at
      `)
      .eq("shop_id", state.shop.id)
      .order("created_at", { ascending: false });

    if (error) throw error;

    state.products = data || [];

    await Promise.all([
      loadProductImages(),
      loadWholesalePrices()
    ]);

    renderProducts();
    updateStats();
  }

  async function loadProductImages() {
    state.images = {};

    if (!state.products.length) return;

    const productIds = state.products.map(product => product.id);

    const { data, error } = await db
      .from("marketplace_product_images")
      .select("id,product_id,image_url,is_primary,display_order")
      .in("product_id", productIds)
      .order("display_order", { ascending: true });

    if (error) {
      console.warn("Could not load product images:", error.message);
      return;
    }

    (data || []).forEach(image => {
      if (!state.images[image.product_id]) {
        state.images[image.product_id] = [];
      }

      state.images[image.product_id].push(image);
    });
  }

  async function loadWholesalePrices() {
    state.wholesale = {};

    if (!state.products.length) return;

    const productIds = state.products.map(product => product.id);

    const { data, error } = await db
      .from("marketplace_wholesale_prices")
      .select("id,product_id,minimum_quantity,maximum_quantity,price_per_unit")
      .in("product_id", productIds)
      .order("minimum_quantity", { ascending: true });

    if (error) {
      console.warn("Could not load wholesale prices:", error.message);
      return;
    }

    (data || []).forEach(tier => {
      if (!state.wholesale[tier.product_id]) {
        state.wholesale[tier.product_id] = [];
      }

      state.wholesale[tier.product_id].push(tier);
    });
  }

  function primaryImage(productId) {
    const images = state.images[productId] || [];

    const primary =
      images.find(image => image.is_primary) ||
      images[0];

    return primary?.image_url || "";
  }

  function safeImageURL(value) {
    if (!value) return "";

    try {
      const url = new URL(value, window.location.origin);

      if (!["https:", "http:"].includes(url.protocol)) {
        return "";
      }

      return url.href;
    } catch {
      return "";
    }
  }

  function renderProducts() {
    const search = (
      elements.productSearch.value || ""
    ).trim().toLowerCase();

    const status = elements.productStatusFilter.value;

    const filtered = state.products.filter(product => {
      const matchesSearch =
        !search ||
        String(product.product_name || "").toLowerCase().includes(search) ||
        String(product.sku || "").toLowerCase().includes(search);

      const matchesStatus =
        !status || product.product_status === status;

      return matchesSearch && matchesStatus;
    });

    elements.productRows.innerHTML = "";

    if (!filtered.length) {
      elements.productEmpty.classList.remove("seller-hidden");

      const message = state.products.length
        ? "No products match your search or selected filter."
        : "No products found. Add your first product to get started.";

      elements.productEmpty.textContent = message;

      return;
    }

    elements.productEmpty.classList.add("seller-hidden");

    filtered.forEach(product => {
      const image = safeImageURL(primaryImage(product.id));

      const row = document.createElement("tr");

      row.innerHTML = `
        <td>
          <div class="seller-product">
            ${
              image
                ? `<img src="${escapeHTML(image)}" alt=""
                     loading="lazy"
                     onerror="this.style.display='none'">`
                : `<div style="width:48px;height:48px;background:#edf2f7;border-radius:8px"></div>`
            }
            <div>
              <strong>${escapeHTML(product.product_name)}</strong>
              <small>${escapeHTML(product.sku || "No SKU")}</small>
            </div>
          </div>
        </td>

        <td>${money(product.retail_price)}</td>

        <td>${Number(product.stock_quantity || 0)}</td>

        <td>
          <span class="seller-status ${escapeHTML(product.product_status)}">
            ${escapeHTML(product.product_status)}
          </span>
        </td>

        <td>
          <div class="seller-actions">
            <button
              type="button"
              class="seller-button secondary"
              data-edit-product="${escapeHTML(product.id)}">
              Edit
            </button>
          </div>
        </td>
      `;

      elements.productRows.appendChild(row);
    });
  }

  function updateStats() {
    const products = state.products;

    elements.statProducts.textContent = products.length;

    elements.statActive.textContent = products.filter(
      p => p.product_status === "active"
    ).length;

    elements.statOutOfStock.textContent = products.filter(
      p => Number(p.stock_quantity || 0) <= 0 &&
           !p.allow_backorders
    ).length;

    elements.statPending.textContent = products.filter(
      p => p.product_status === "pending"
    ).length;
  }

  function editProduct(productId) {
    const product = state.products.find(
      item => item.id === productId
    );

    if (!product) {
      showNotice("Product could not be found.", "error");
      return;
    }

    clearNotice();

    state.editingProductId = product.id;

    elements.productId.value = product.id;
    elements.productName.value = product.product_name || "";
    elements.productCategory.value = product.category || "";
    elements.productSku.value = product.sku || "";
    elements.productPrice.value = product.retail_price ?? "";
    elements.productStock.value = product.stock_quantity ?? 0;
    elements.productUnit.value = product.unit || "piece";
    elements.productStatus.value =
      ["draft", "pending"].includes(product.product_status)
        ? product.product_status
        : "draft";

    elements.productDescription.value = product.description || "";
    elements.allowBackorders.checked = !!product.allow_backorders;
    elements.wholesaleEnabled.checked = !!product.wholesale_enabled;

    elements.wholesaleMinimum.value =
      product.wholesale_min_quantity || 10;

    const tiers = state.wholesale[product.id] || [];

    elements.wholesalePrice.value =
      tiers[0]?.price_per_unit ?? "";

    elements.editorTitle.textContent = "Edit product";
    elements.saveProductButton.textContent = "Update product";

    $("productEditor").classList.remove("seller-hidden");

    const wholesaleToggle = $("wholesaleEnabled");

    wholesaleToggle.dispatchEvent(
      new Event("change")
    );

    elements.editor.scrollIntoView({
      behavior: "smooth",
      block: "start"
    });
  }

  function validateForm() {
    const name = elements.productName.value.trim();
    const category = elements.productCategory.value;
    const rawPrice = elements.productPrice.value.trim();
    const price = rawPrice === "" ? null : Number(rawPrice);
    const stock = Number(elements.productStock.value);
    const status = elements.productStatus.value;

    if (!name) {
      throw new Error("Enter a product name.");
    }

    if (!category) {
      throw new Error("Select a product category.");
    }

    if (price === null && status !== "draft") {
      throw new Error("Enter a retail price before submitting a product for review.");
    }

    if (price !== null && (!Number.isFinite(price) || price <= 0)) {
      throw new Error("Enter a valid retail price greater than zero.");
    }

    if (elements.wholesaleEnabled.checked && price === null) {
      throw new Error("Enter a retail price before enabling wholesale pricing.");
    }

    if (!Number.isInteger(stock) || stock < 0) {
      throw new Error("Stock must be a whole number of zero or more.");
    }

    if (elements.wholesaleEnabled.checked) {
      const minimum = Number(elements.wholesaleMinimum.value);
      const wholesalePrice = Number(elements.wholesalePrice.value);

      if (!Number.isInteger(minimum) || minimum < 1) {
        throw new Error("Enter a valid minimum wholesale quantity.");
      }

      if (
        !Number.isFinite(wholesalePrice) ||
        wholesalePrice <= 0
      ) {
        throw new Error("Enter a valid wholesale price.");
      }

      if (wholesalePrice >= price) {
        throw new Error(
          "Wholesale price must be lower than the retail price."
        );
      }
    }

    const files = Array.from(elements.productImages.files || []);

    if (files.length > CONFIG.maxImagesPerSave) {
      throw new Error(
        `You can upload a maximum of ${CONFIG.maxImagesPerSave} images at a time.`
      );
    }

    files.forEach(file => {
      if (!CONFIG.allowedImageTypes.includes(file.type)) {
        throw new Error(
          `${file.name}: use JPG, PNG or WebP images only.`
        );
      }

      if (file.size > CONFIG.maxImageBytes) {
        throw new Error(
          `${file.name}: image exceeds the 5MB limit.`
        );
      }
    });

    return true;
  }

  function buildProductPayload() {
    return {
      shop_id: state.shop.id,
      product_name: elements.productName.value.trim(),
      description: elements.productDescription.value.trim() || null,
      category: elements.productCategory.value,
      sku: elements.productSku.value.trim() || null,
      retail_price: elements.productPrice.value.trim() === "" ? null : Number(elements.productPrice.value),
      stock_quantity: Number(elements.productStock.value),
      unit: elements.productUnit.value,
      allow_backorders: elements.allowBackorders.checked,
      wholesale_enabled: elements.wholesaleEnabled.checked,
      wholesale_min_quantity: elements.wholesaleEnabled.checked
        ? Number(elements.wholesaleMinimum.value)
        : 1,
      product_status: elements.productStatus.value,
      updated_at: new Date().toISOString()
    };
  }

  async function saveProduct() {
    if (state.saving) return;

    clearNotice();

    if (!state.shop || state.shop.status !== "approved") {
      showNotice(
        "Your shop is not approved for product management.",
        "error"
      );
      return;
    }

    if (state.shop.owner_user_id !== state.user.id) {
      showNotice(
        "The signed-in account does not own this shop.",
        "error"
      );
      return;
    }

    try {
      validateForm();

      state.saving = true;
      setButtonBusy(
        elements.saveProductButton,
        true,
        "Saving product..."
      );

      const payload = buildProductPayload();

      let productId = state.editingProductId;

      if (productId) {
        const { data, error } = await db
          .from("marketplace_products")
          .update(payload)
          .eq("id", productId)
          .eq("shop_id", state.shop.id)
          .select("id")
          .single();

        if (error) throw error;

        if (!data?.id) {
          throw new Error(
            "The product was not updated. Check your shop permissions."
          );
        }
      } else {
        payload.slug = makeSlug(payload.product_name);

        const { data, error } = await db
          .from("marketplace_products")
          .insert(payload)
          .select("id")
          .single();

        if (error) throw error;

        productId = data.id;
      }

      await saveWholesalePrice(productId);

      const uploadedCount = await uploadProductImages(productId);

      resetEditor();
      await loadProducts();

      showNotice(
        uploadedCount
          ? `Product saved successfully. ${uploadedCount} image(s) uploaded.`
          : "Product saved successfully.",
        "success"
      );

    } catch (error) {
      console.error("Product save error:", error);

      showNotice(
        error.message ||
          "Unable to save product. Please try again.",
        "error"
      );
    } finally {
      state.saving = false;
      setButtonBusy(elements.saveProductButton, false);
    }
  }

  async function saveWholesalePrice(productId) {
    const enabled = elements.wholesaleEnabled.checked;

    const { data: existing, error: readError } = await db
      .from("marketplace_wholesale_prices")
      .select("id")
      .eq("product_id", productId)
      .order("minimum_quantity", { ascending: true })
      .limit(1);

    if (readError) throw readError;

    const existingTier = existing?.[0] || null;

    if (!enabled) {
      if (existingTier) {
        const { error } = await db
          .from("marketplace_wholesale_prices")
          .delete()
          .eq("product_id", productId);

        if (error) throw error;
      }

      return;
    }

    const minimum = Number(elements.wholesaleMinimum.value);
    const price = Number(elements.wholesalePrice.value);

    const tierPayload = {
      product_id: productId,
      minimum_quantity: minimum,
      maximum_quantity: null,
      price_per_unit: price
    };

    if (existingTier) {
      const { error } = await db
        .from("marketplace_wholesale_prices")
        .update(tierPayload)
        .eq("id", existingTier.id);

      if (error) throw error;
    } else {
      const { error } = await db
        .from("marketplace_wholesale_prices")
        .insert(tierPayload);

      if (error) throw error;
    }
  }

  async function uploadProductImages(productId) {
    const files = Array.from(elements.productImages.files || []);

    if (!files.length) return 0;

    let uploaded = 0;

    for (const file of files) {
      const extension = file.name.split(".").pop().toLowerCase();
      const safeExtension = ["jpg", "jpeg", "png", "webp"].includes(extension)
        ? extension
        : "jpg";

      const path = [
        state.shop.id,
        productId,
        `${crypto.randomUUID()}.${safeExtension}`
      ].join("/");

      const { data: uploadedFile, error: uploadError } =
        await db.storage
          .from(CONFIG.imageBucket)
          .upload(path, file, {
            cacheControl: "3600",
            contentType: file.type,
            upsert: false
          });

      if (uploadError) {
        throw new Error(
          `Image upload failed for ${file.name}: ${uploadError.message}`
        );
      }

      const { data: publicData } = db.storage
        .from(CONFIG.imageBucket)
        .getPublicUrl(uploadedFile.path);

      const imageURL = publicData?.publicUrl;

      if (!imageURL) {
        throw new Error(
          `Could not generate a public URL for ${file.name}.`
        );
      }

      const { error: recordError } = await db
        .from("marketplace_product_images")
        .insert({
          product_id: productId,
          image_url: imageURL,
          is_primary: uploaded === 0,
          display_order: uploaded
        });

      if (recordError) {
        throw new Error(
          `Image uploaded but its database record failed: ${recordError.message}`
        );
      }

      uploaded += 1;
    }

    return uploaded;
  }

  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (quoted) {
        if (char === '"' && text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else if (char === '"') {
          quoted = false;
        } else {
          field += char;
        }
      } else if (char === '"') {
        quoted = true;
      } else if (char === ",") {
        row.push(field);
        field = "";
      } else if (char === "\n") {
        row.push(field.replace(/\r$/, ""));
        if (row.some(value => value.trim())) rows.push(row);
        row = [];
        field = "";
      } else {
        field += char;
      }
    }
    row.push(field.replace(/\r$/, ""));
    if (row.some(value => value.trim())) rows.push(row);
    if (quoted) throw new Error("The CSV has an unclosed quoted field.");
    if (rows.length < 2) throw new Error("The CSV contains no product rows.");
    const headers = rows[0].map(value => value.trim().replace(/^\uFEFF/, ""));
    return rows.slice(1).map(values => Object.fromEntries(
      headers.map((header, index) => [header, values[index] ?? ""])
    ));
  }

  async function importDraftCSV(file) {
    if (!file || !/\.csv$/i.test(file.name)) {
      throw new Error("Choose a CSV file.");
    }
    if (!state.shop || state.shop.status !== "approved" ||
        state.shop.owner_user_id !== state.user.id) {
      throw new Error("The signed-in account must own an approved shop to import products.");
    }

    const textContent = await file.text();
    const sourceRows = parseCSV(textContent);
    const categories = new Set([
      "Building & Construction", "Electrical", "Electronics", "Bookshop"
    ]);
    const nameKey = value => String(value || "").trim().toLowerCase();
    const existingNames = new Set(state.products.map(p => nameKey(p.product_name)));
    const seen = new Set();
    const payloads = [];

    for (const source of sourceRows) {
      const name = String(source.product_name || "").trim();
      const category = String(source.department || source.category || "").trim();
      if (!name) continue;
      if (!categories.has(category)) {
        throw new Error('Unsupported department for "' + name + '": ' + category);
      }
      const key = nameKey(name);
      if (existingNames.has(key) || seen.has(key)) continue;
      seen.add(key);
      const unit = String(source.unit || "piece").trim().toLowerCase();
      const allowedUnits = new Set(["piece","item","bag","kg","tonne","litre","metre","box","carton","set","pack"]);
      payloads.push({
        shop_id: state.shop.id,
        product_name: name.slice(0, 180),
        slug: makeSlug(name),
        description: String(source.draft_description || source.description || "").trim() || null,
        category,
        sku: String(source.sku || "").trim() || null,
        retail_price: null,
        stock_quantity: 0,
        unit: allowedUnits.has(unit) ? unit : "piece",
        allow_backorders: false,
        wholesale_enabled: false,
        wholesale_min_quantity: 1,
        product_status: "draft"
      });
    }

    if (!payloads.length) {
      showNotice("No new products to import. All rows were duplicates or empty.", "info");
      return;
    }

    let inserted = 0;
    for (let offset = 0; offset < payloads.length; offset += 10) {
      const batch = payloads.slice(offset, offset + 10);
      const { data, error } = await db
        .from("marketplace_products")
        .insert(batch)
        .select("id");
      if (error) {
        throw new Error("Imported " + inserted + " of " + payloads.length +
          " new drafts before an error: " + error.message +
          ". You can safely retry; existing product names are skipped.");
      }
      inserted += data?.length || batch.length;
    }

    await loadProducts();
    showNotice("Import complete: " + inserted + " products saved as drafts. " +
      (sourceRows.length - inserted) + " rows were skipped as duplicates or blank.", "success");
  }

  async function handleDraftCSVImport() {
    const file = elements.importProductsFile.files?.[0];
    if (!file) return;
    setButtonBusy(elements.importProductsButton, true, "Importing drafts...");
    try {
      await importDraftCSV(file);
    } catch (error) {
      console.error("Draft CSV import failed:", error);
      showNotice(error.message || "Could not import draft CSV.", "error");
    } finally {
      elements.importProductsFile.value = "";
      setButtonBusy(elements.importProductsButton, false);
    }
  }

  async function signOut() {
    const { error } = await db.auth.signOut();

    if (error) {
      showNotice(error.message, "error");
      return;
    }

    window.location.href = "customer-signin.html?next=seller-centre";
  }

  function bindEvents() {
    elements.shopProfileForm.addEventListener(
      "submit",
      saveShopProfile
    );

    if (elements.shopSelector) {
      elements.shopSelector.addEventListener("change", async () => {
        const selected = state.shops.find(shop => shop.id === elements.shopSelector.value);
        if (!selected) return;
        updateShopPanel(selected);
        await loadProducts();
      });
    }

    elements.addProductButton.addEventListener(
      "click",
      openEditor
    );

    elements.importProductsButton.addEventListener("click", () => {
      elements.importProductsFile.click();
    });
    elements.importProductsFile.addEventListener("change", handleDraftCSVImport);

    $("closeProductEditor").addEventListener(
      "click",
      resetEditor
    );

    $("cancelProductButton").addEventListener(
      "click",
      resetEditor
    );

    elements.productForm.addEventListener(
      "submit",
      event => {
        event.preventDefault();
        saveProduct();
      }
    );

    elements.productSearch.addEventListener(
      "input",
      renderProducts
    );

    elements.productStatusFilter.addEventListener(
      "change",
      renderProducts
    );

    elements.productRows.addEventListener(
      "click",
      event => {
        const button = event.target.closest(
          "[data-edit-product]"
        );

        if (!button) return;

        editProduct(button.dataset.editProduct);
      }
    );

    $("sellerSignOut").addEventListener(
      "click",
      event => {
        event.preventDefault();
        signOut();
      }
    );
  }

  async function initialize() {
    try {
      if (!db) {
        throw new Error(
          "MEI One Supabase client is unavailable. Check your configuration files."
        );
      }

      bindEvents();

      await loadCurrentUser();

      if (!state.user) return;

      const shop = await loadShop();

      if (shop) {
        await loadProducts();
      } else {
        state.products = [];
        renderProducts();
        updateStats();
      }

    } catch (error) {
      console.error("Seller Centre initialization error:", error);

      elements.shopLoading.classList.add("seller-hidden");

      showNotice(
        error.message ||
          "Unable to load Seller Centre. Please refresh and try again.",
        "error"
      );
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initialize);
  } else {
    initialize();
  }

})();
