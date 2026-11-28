
(function () {
  "use strict";

  const form = document.getElementById("supplierForm");

  if (!form) return;

  const notice = document.getElementById("notice");
  const submitBtn = document.getElementById("submitBtn");

  const field = id => document.getElementById(id);
  const value = id => field(id).value.trim();

  function getSupabaseClient() {
    return window.MEI_SUPABASE ||
      window.supabaseClient ||
      window.MEISupabase ||
      null;
  }

  function showNotice(message, type) {
    notice.textContent = message;
    notice.className = "notice show " + type;

    notice.scrollIntoView({
      behavior: "smooth",
      block: "center"
    });
  }

  function updateSupplierDefaults() {
    const international =
      value("supplier_kind") === "international_supplier";

    if (!field("country_code").dataset.edited) {
      field("country_code").value = international ? "CN" : "KE";
    }

    if (!field("currency_code").dataset.edited) {
      field("currency_code").value = international ? "USD" : "KES";
    }

    const integration = value("integration_type");
    const isAliExpress = integration === "aliexpress";
    const isJsonFeed = integration === "json_feed";

    field("feedField").style.display =
      isJsonFeed ? "block" : "none";

    field("catalogue_feed_url").required = isJsonFeed;

    if (isAliExpress && !international) {
      field("supplier_kind").value = "international_supplier";
      updateSupplierDefaults();
    }
  }

  ["country_code", "currency_code"].forEach(id => {
    field(id).addEventListener("input", function () {
      this.dataset.edited = "true";
    });
  });

  field("supplier_kind").addEventListener(
    "change",
    updateSupplierDefaults
  );

  field("integration_type").addEventListener(
    "change",
    updateSupplierDefaults
  );

  updateSupplierDefaults();

  form.addEventListener("submit", async function (event) {
    event.preventDefault();

    if (!form.reportValidity()) return;

    const sb = getSupabaseClient();

    if (!sb || !sb.auth || !sb.functions) {
      showNotice(
        "MEI One could not initialise the shared Supabase client. Please refresh the page and try again.",
        "error"
      );
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = "Submitting application...";

    try {
      const {
        data: authData,
        error: authError
      } = await sb.auth.getUser();

      if (authError) throw authError;

      const user = authData && authData.user;

      if (!user) {
        showNotice(
          "Please sign in to your MEI One account before applying.",
          "error"
        );
        return;
      }

      const supplierKind = value("supplier_kind");
      const integrationType = value("integration_type");

      const countryCode =
        value("country_code").toUpperCase();

      const currencyCode =
        value("currency_code").toUpperCase();

      const skuText = value("estimated_sku_count");

      if (supplierKind === "kenyan_supplier" &&
          countryCode !== "KE") {
        throw new Error(
          "A Kenyan supplier must use country code KE."
        );
      }

      if (supplierKind === "international_supplier" &&
          countryCode === "KE") {
        throw new Error(
          "Choose a country other than KE for an international supplier."
        );
      }

      if (integrationType === "aliexpress" &&
          supplierKind !== "international_supplier") {
        throw new Error(
          "AliExpress applications must be international suppliers."
        );
      }

      const categories = value("product_categories")
        .split(",")
        .map(item => item.trim())
        .filter(Boolean)
        .slice(0, 20);

      const payload = {
        action: "apply_supplier",

        supplier_kind: supplierKind,
        business_name: value("business_name"),

        country_code: countryCode,
        currency_code: currencyCode,

        integration_type: integrationType,

        business_email: value("business_email"),
        contact_phone: value("contact_phone"),

        website_url: value("website_url"),
        catalogue_feed_url: value("catalogue_feed_url"),

        business_registration_ref:
          value("business_registration_ref"),

        product_categories: categories,

        estimated_sku_count:
          skuText === "" ? null : Number(skuText),

        notes: value("notes")
      };

      const {
        data,
        error
      } = await sb.functions.invoke(
        "marketplace-supplier-engine",
        {
          body: payload
        }
      );

      if (error) {
        let message =
          error.message ||
          "Supplier application could not be submitted.";

        if (
          error.context &&
          typeof error.context.json === "function"
        ) {
          try {
            const detail =
              await error.context.clone().json();

            if (detail.error) {
              message = detail.error;
            }
          } catch (_) {}
        }

        throw new Error(message);
      }

      if (!data || data.success !== true) {
        throw new Error(
          data?.error ||
          "The supplier engine did not confirm the application."
        );
      }

      const application = data.application || {};
      const reference = application.id || "Received";

      showNotice(
        "Your supplier application has been received. " +
        "Reference: " + reference +
        ". Status: Pending review. Supplier ordering and automatic " +
        "synchronisation remain inactive until approval and configuration.",
        "ok"
      );

      form.reset();

      delete field("country_code").dataset.edited;
      delete field("currency_code").dataset.edited;

      updateSupplierDefaults();

      submitBtn.textContent = "Application submitted";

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

    } finally {
      if (submitBtn.textContent !== "Application submitted") {
        submitBtn.disabled = false;
        submitBtn.textContent = "Submit supplier application";
      }
    }
  });

})();
