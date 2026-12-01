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
  const state = { categories: [], query: "" };

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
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
      " provider-registration categories";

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
      const section = node("section", "catalogue-group");
      section.appendChild(node("h3", "catalogue-group-title",
        groupName + " (" + items.length + ")"));
      const grid = node("div", "catalogue-live-grid");

      items.forEach(item => {
        const card = node("article", "catalogue-live-card");
        const top = node("div", "catalogue-card-top");
        top.appendChild(node("span", "catalogue-card-icon", item.icon || "•"));
        const badges = node("div", "catalogue-card-badges");
        badges.appendChild(node("span", "catalogue-badge registration",
          "Provider applications open"));
        if (item.requires_verification) {
          badges.appendChild(node("span", "catalogue-badge verification",
            "Verification required"));
        }
        top.appendChild(badges);
        card.appendChild(top);
        card.appendChild(node("h4", "catalogue-card-title", item.subservice_name));
        card.appendChild(node("p", "catalogue-card-description",
          item.description || "Provider category available for application."));
        card.appendChild(node("p", "catalogue-customer-status",
          item.is_active
            ? "Customer service enabled"
            : "Customer bookings not yet enabled"));
        const link = node("a", "catalogue-apply-link", "Apply to offer this service →");
        link.href = "partner-apply.html";
        card.appendChild(link);
        grid.appendChild(card);
      });

      section.appendChild(grid);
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
