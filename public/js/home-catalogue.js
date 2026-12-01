/* MEI ONE — LIVE HOMEPAGE PROVIDER CATALOGUE
   Reads only categories explicitly enabled for provider registration.
   Customer booking availability remains controlled by service activation.
*/
(function () {
  "use strict";

  const root = document.getElementById("categoryGrid");
  const search = document.getElementById("catalogueSearch");
  const summary = document.getElementById("catalogueSummary");
  if (!root || !summary) return;

  const client = window.MEI_SUPABASE || window.supabaseClient;
  const state = { categories: [], providers: [], providerLookupReady: false, query: "" };

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function showComingSoon(serviceName) {
    let dialog = document.getElementById("providerComingSoonDialog");
    if (!dialog) {
      dialog = node("dialog", "provider-coming-dialog");
      dialog.id = "providerComingSoonDialog";
      const title = node("h3", "", "Provider coming soon");
      const message = node("p", "provider-coming-message",
        "We are onboarding and verifying providers for this service. It will become available once an approved provider is listed.");
      const actions = node("div", "dialog-actions");
      const close = node("button", "btn btn-primary", "Got it");
      close.type = "button";
      close.addEventListener("click", () => dialog.close());
      actions.appendChild(close);
      dialog.append(title, message, actions);
      document.body.appendChild(dialog);
      dialog.addEventListener("click", event => {
        if (event.target === dialog) dialog.close();
      });
    }
    dialog.querySelector("h3").textContent = serviceName + " — coming soon";
    dialog.showModal();
  }

  function hasApprovedProvider(item) {
    const code = String(item.subservice_code || "").toLowerCase();
    const name = String(item.subservice_name || "").toLowerCase();
    return state.providers.some(provider => {
      const codes = Array.isArray(provider.service_codes) ? provider.service_codes : [];
      const names = Array.isArray(provider.service_names) ? provider.service_names : [];
      return codes.some(value => String(value).toLowerCase() === code) ||
        names.some(value => String(value).toLowerCase() === name);
    });
  }

  function addProviderPlaceholder(card, item) {
    const preview = node("div", "provider-preview");
    preview.appendChild(node("div", "provider-photo-placeholder", "👤"));
    const copy = node("div", "provider-preview-copy");
    copy.appendChild(node("strong", "", "Provider profile"));
    copy.appendChild(node("span", "", "No approved provider is listed yet"));
    preview.appendChild(copy);
    const button = node("button", "provider-preview-button", "View");
    button.type = "button";
    button.addEventListener("click", () => showComingSoon(item.subservice_name));
    preview.appendChild(button);
    card.appendChild(preview);
  }

  function render() {
    const q = state.query.trim().toLocaleLowerCase();
    const filtered = state.categories.filter(item => {
      const haystack = [
        item.subservice_name, item.description, item.category_group,
        item.subservice_code
      ].join(" ").toLocaleLowerCase();
      return !q || haystack.includes(q);
    });

    root.replaceChildren();
    summary.textContent = filtered.length + " of " + state.categories.length +
      " provider-registration categories" +
      (q ? " matching your search" : " across all service groups");

    if (!filtered.length) {
      root.appendChild(node("p", "catalogue-empty",
        state.categories.length ? "No categories match your search." :
        "No provider categories are currently available."));
      return;
    }

    const groups = new Map();
    filtered.forEach(item => {
      const group = item.category_group || "Other services";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(item);
    });

    groups.forEach((items, groupName) => {
      const section = document.createElement("details");
      section.className = "catalogue-group";
      section.open = Boolean(q);

      const heading = node("summary", "catalogue-group-summary");
      const headingText = node("span", "catalogue-group-heading");
      headingText.appendChild(node("span", "catalogue-group-name", groupName));
      headingText.appendChild(node("span", "catalogue-group-count",
        items.length + (items.length === 1 ? " service category" : " service categories")));
      heading.appendChild(headingText);
      section.appendChild(heading);

      const content = node("div", "catalogue-group-content");
      const grid = node("div", "catalogue-live-grid");

      items.forEach(item => {
        const card = node("article", "catalogue-live-card");
        const top = node("div", "catalogue-card-top");
        top.appendChild(node("span", "catalogue-card-icon", item.icon || "•"));

        const badges = node("div", "catalogue-card-badges");
        badges.appendChild(node("span", "catalogue-badge registration",
          "Applications open"));
        if (item.requires_verification) {
          badges.appendChild(node("span", "catalogue-badge verification",
            "Verification required"));
        }
        top.appendChild(badges);
        card.appendChild(top);
        card.appendChild(node("h4", "catalogue-card-title", item.subservice_name));
        if (item.description) {
          card.appendChild(node("p", "catalogue-card-description", item.description));
        }
        card.appendChild(node("p", "catalogue-customer-status",
          item.is_active
            ? "Customer service enabled"
            : "Customer bookings not yet enabled"));

        if (state.providerLookupReady && !hasApprovedProvider(item)) {
          addProviderPlaceholder(card, item);
        }

        const link = node("a", "catalogue-apply-link", "Apply to offer this service →");
        link.href = "partner-apply.html";
        card.appendChild(link);
        grid.appendChild(card);
      });

      content.appendChild(grid);
      section.appendChild(content);
      root.appendChild(section);
    });
  }

  async function load() {
    if (!client || typeof client.from !== "function") {
      summary.textContent = "The live catalogue could not connect. Please refresh the page.";
      root.replaceChildren(node("p", "catalogue-empty",
        "Catalogue connection is unavailable. Please refresh or try again later."));
      return;
    }

    summary.textContent = "Loading live provider categories…";
    root.replaceChildren(node("p", "catalogue-empty", "Loading catalogue…"));

    const { data, error } = await client
      .from("service_subservices")
      .select("subservice_code,subservice_name,description,icon,category_group,is_active,requires_verification,display_order")
      .eq("provider_registration_enabled", true)
      .order("category_group", { ascending: true })
      .order("display_order", { ascending: true })
      .order("subservice_name", { ascending: true })
      .limit(500);

    if (error) {
      console.error("MEI One homepage catalogue:", error);
      summary.textContent = "Unable to load the live catalogue.";
      root.replaceChildren(node("p", "catalogue-empty",
        "We could not load service categories. Please refresh the page."));
      return;
    }

    state.categories = Array.isArray(data) ? data : [];
    try {
      const { data: providers, error: providerError } = await client.rpc("list_public_providers", {
        p_service_code: null, p_search: null, p_location: null
      });
      if (!providerError && Array.isArray(providers)) {
        state.providers = providers;
        state.providerLookupReady = true;
      }
    } catch (providerError) {
      console.warn("MEI One approved provider lookup unavailable:", providerError);
    }
    render();
  }

  if (search) {
    search.addEventListener("input", function () {
      state.query = search.value || "";
      render();
    });
  }

  load();
})();
