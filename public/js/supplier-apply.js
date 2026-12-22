
/* ============================================================
   MEI ONE — SUPPLIER APPLICATION
   File: public/js/supplier-apply.js

   Uses:
   - Shared Supabase client for login session
   - MEI One Python FastAPI backend on Render
   - marketplace_supplier_applications table

   Does not activate supplier accounts or synchronisation.
   ============================================================ */

(function () {
  "use strict";

  const form = document.getElementById("supplierForm");

  if (!form) return;

  const notice = document.getElementById("notice");
  const submitBtn = document.getElementById("submitBtn");

  const field = id => document.getElementById(id);

  function value(id) {
    const element = field(id);
    return element ? String(element.value || "").trim() : "";
  }

  function showNotice(message, type) {
    if (!notice) {
      console.error("Supplier application:", message);
      return;
    }

    notice.textContent = message;
    notice.className = "notice show " + type;

    notice.scrollIntoView({
      behavior: "smooth",
      block: "center"
    });
  }

  function getSupabaseClient() {
    return (
      window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null
    );
  }

  function updateSupplierDefaults() {
    const supplierKind = field("supplier_kind");
    const country = field("country_code");
    const currency = field("currency_code");
    const integration = field("integration_type");
    const feedField = field("feedField");
    const feedUrl = field("catalogue_feed_url");

    if (
      !supplierKind ||
      !country ||
      !currency ||
      !integration
    ) {
      return;
    }

    const international =
      supplierKind.value === "international_supplier";

    if (!country.dataset.edited) {
      country.value = international ? "CN" : "KE";
    }

    if (!currency.dataset.edited) {
      currency.value = international ? "USD" : "KES";
    }

    const isAliExpress =
      integration.value === "aliexpress";

    const isJsonFeed =
      integration.value === "json_feed";

    if (feedField) {
      feedField.style.display =
        isJsonFeed ? "block" : "none";
    }

    if (feedUrl) {
      feedUrl.required = isJsonFeed;
    }

    if (
      isAliExpress &&
      supplierKind.value !== "international_supplier"
    ) {
      supplierKind.value = "international_supplier";
      updateSupplierDefaults();
    }
  }

  /* ----------------------------------------------------------
     INPUT EVENTS
     ---------------------------------------------------------- */

  ["country_code", "currency_code"].forEach(id => {
    const element = field(id);

    if (!element) return;

    element.addEventListener("input", function () {
      this.dataset.edited = "true";
    });
  });

  if (field("supplier_kind")) {
    field("supplier_kind").addEventListener(
      "change",
      updateSupplierDefaults
    );
  }

  if (field("integration_type")) {
    field("integration_type").addEventListener(
      "change",
      updateSupplierDefaults
    );
  }

  updateSupplierDefaults();

  /* ----------------------------------------------------------
     VALIDATION HELPERS
     ---------------------------------------------------------- */

  function validHttpsUrl(input, label) {
    if (!input) return;

    let parsed;

    try {
      parsed = new URL(input);
    } catch (_) {
      throw new Error(label + " must be a valid URL.");
    }

    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      (parsed.port && parsed.port !== "443")
    ) {
      throw new Error(
        label + " must use a secure HTTPS address."
      );
    }
  }

  function getCategories() {
    return value("product_categories")
      .split(",")
      .map(item => item.trim())
      .filter(Boolean)
      .slice(0, 20);
  }

  /* ----------------------------------------------------------
     FORM SUBMISSION
     ---------------------------------------------------------- */

  form.addEventListener("submit", async function (event) {
    event.preventDefault();

    if (form.dataset.submitting === "true") return;

    if (!form.reportValidity()) return;

    const sb = getSupabaseClient();

    if (
      !sb ||
      !sb.auth ||
      typeof sb.auth.getUser !== "function" ||
      typeof sb.auth.getSession !== "function"
    ) {
      showNotice(
        "MEI One could not initialise the shared Supabase client. Please refresh and try again.",
        "error"
      );
      return;
    }

    form.dataset.submitting = "true";

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Submitting application...";
    }

    let retryApplicationId = null;

    try {
      /* ------------------------------------------------------
         AUTHENTICATION
         ------------------------------------------------------ */

      const {
        data: authData,
        error: authError
      } = await sb.auth.getUser();

      if (authError) throw authError;

      const user = authData && authData.user;
      const { data: sessionData, error: sessionError } = await sb.auth.getSession();
      if (sessionError) throw sessionError;
      const accessToken = sessionData && sessionData.session && sessionData.session.access_token;

      if (!user || !accessToken) {
        showNotice(
          "Please sign in to your MEI One account before applying.",
          "error"
        );
        return;
      }

      /* ------------------------------------------------------
         READ FORM DATA
         ------------------------------------------------------ */

      const supplierKind = value("supplier_kind");
      const integrationType = value("integration_type");

      const countryCode =
        value("country_code").toUpperCase();

      const currencyCode =
        value("currency_code").toUpperCase();

      const businessName = value("business_name");

      const websiteUrl = value("website_url");
      const feedUrl = value("catalogue_feed_url");

      const skuText = value("estimated_sku_count");

      /* ------------------------------------------------------
         BUSINESS VALIDATION
         ------------------------------------------------------ */

      if (
        !["kenyan_supplier", "international_supplier"]
          .includes(supplierKind)
      ) {
        throw new Error("Please select a valid supplier type.");
      }

      if (businessName.length < 2 || businessName.length > 160) {
        throw new Error(
          "Business name must contain between 2 and 160 characters."
        );
      }

      if (!/^[A-Z]{2}$/.test(countryCode)) {
        throw new Error("Enter a valid two-letter country code.");
      }

      if (!/^[A-Z]{3}$/.test(currencyCode)) {
        throw new Error("Enter a valid three-letter currency code.");
      }

      if (
        supplierKind === "kenyan_supplier" &&
        countryCode !== "KE"
      ) {
        throw new Error(
          "A Kenyan supplier must use country code KE."
        );
      }

      if (
        supplierKind === "international_supplier" &&
        countryCode === "KE"
      ) {
        throw new Error(
          "Choose a country other than KE for an international supplier."
        );
      }

      if (
        !["manual", "json_feed", "custom_api", "aliexpress"]
          .includes(integrationType)
      ) {
        throw new Error("Select a valid integration type.");
      }

      if (
        integrationType === "aliexpress" &&
        supplierKind !== "international_supplier"
      ) {
        throw new Error(
          "AliExpress applications must be international suppliers."
        );
      }

      if (skuText !== "") {
        const skuCount = Number(skuText);

        if (
          !Number.isSafeInteger(skuCount) ||
          skuCount < 0
        ) {
          throw new Error(
            "Estimated SKU count must be a non-negative whole number."
          );
        }
      }

      validHttpsUrl(websiteUrl, "Business website");
      validHttpsUrl(feedUrl, "Catalogue feed");

      if (integrationType === "json_feed" && !feedUrl) {
        throw new Error(
          "Please provide the catalogue feed URL for JSON feed integration."
        );
      }

      /* ------------------------------------------------------
         BUILD APPLICATION PAYLOAD

         Field names match the deployed Edge Function.
         ------------------------------------------------------ */

      const payload = {
        supplier_kind: supplierKind,
        business_name: businessName,

        country_code: countryCode,
        currency_code: currencyCode,

        integration_type: integrationType,

        business_email: value("business_email"),
        contact_phone: value("contact_phone"),

        website_url: websiteUrl,
        catalogue_feed_url: feedUrl,

        business_registration_ref:
          value("business_registration_ref"),

        product_categories: getCategories(),

        estimated_sku_count:
          skuText === "" ? null : Number(skuText),

        notes: value("notes")
      };

      /* ------------------------------------------------------
         CALL PYTHON BACKEND
         ------------------------------------------------------ */

      const response = await fetch(
        "https://mei-one-backend.onrender.com/api/suppliers/apply",
        {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + accessToken,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload)
        }
      );

      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success !== true) {
        const detail = data.detail;
        if (detail && typeof detail === "object" && detail.application_id) {
          retryApplicationId = detail.application_id;
        } else if (data.application_id) {
          retryApplicationId = data.application_id;
        }
        const message = typeof detail === "string"
          ? detail
          : detail && detail.message
            ? detail.message
            : data.error || "Supplier application could not be submitted.";
        throw new Error(message);
      }

      /* ------------------------------------------------------
         SUCCESS
         ------------------------------------------------------ */

      const application = data.application || {};
      const reference = application.id || "Received";

      showNotice(
        "Your supplier application has been received. Reference: " + reference +
        ". A KES 2,500 M-Pesa setup prompt has been requested on your registered phone. " +
        "Your supplier application is automatically approved only after Safaricom verifies successful payment. " +
        "Supplier connection and catalogue synchronisation are configured separately.",
        "ok"
      );

      form.reset();

      ["country_code", "currency_code"].forEach(id => {
        const element = field(id);

        if (element) {
          delete element.dataset.edited;
        }
      });

      updateSupplierDefaults();

      if (submitBtn) {
        submitBtn.textContent = "Application submitted";
      }

    } catch (error) {
      console.error(
        "MEI One supplier application error:",
        error
      );

      showNotice(
        error.message ||
        "We could not submit your application. Please try again.",
        "error"
      );

      if (retryApplicationId && notice) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "submit-btn";
        retry.textContent = "Retry KES 2,500 M-Pesa setup payment";
        retry.addEventListener("click", async function () {
          retry.disabled = true;
          retry.textContent = "Requesting M-Pesa prompt...";
          try {
            const { data: retrySessionData, error: retrySessionError } = await sb.auth.getSession();
            if (retrySessionError) throw retrySessionError;
            const retryToken = retrySessionData && retrySessionData.session && retrySessionData.session.access_token;
            if (!retryToken) throw new Error("Your login session has expired. Please sign in again.");
            const retryResponse = await fetch(
              "https://mei-one-backend.onrender.com/api/suppliers/setup-payment",
              {
                method: "POST",
                headers: {
                  "Authorization": "Bearer " + retryToken,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({
                  application_id: retryApplicationId,
                  phone_number: value("contact_phone")
                })
              }
            );
            const data = await retryResponse.json().catch(() => ({}));
            if (!retryResponse.ok || data.success !== true) {
              const detail = data.detail;
              throw new Error(typeof detail === "string" ? detail : detail?.message || data.error || "Payment retry was not confirmed.");
            }
            showNotice(
              "M-Pesa STK prompt sent to " + (data.payment?.phone || value("contact_phone")) +
              ". Enter your PIN. Your supplier application will be approved automatically after verified successful payment.",
              "ok"
            );
          } catch (retryError) {
            retry.disabled = false;
            retry.textContent = "Retry KES 2,500 M-Pesa setup payment";
            showNotice(retryError.message || "Could not retry supplier setup payment.", "error");
            notice.appendChild(retry);
          }
        });
        notice.appendChild(retry);
      }

    } finally {
      delete form.dataset.submitting;

      if (submitBtn) {
        if (submitBtn.textContent !== "Application submitted") {
          submitBtn.disabled = false;
          submitBtn.textContent = "Submit supplier application";
        }
      }
    }
  });

})();
