/* MEI One Growth & Lead Discovery — backend-backed admin module.
   All prospect reads/writes go through the authenticated Python API.
   This module records outreach; it does not send email or scrape private contacts. */
(function (window, document) {
  "use strict";
  if (window.MEIGrowthLeadsLoaded) return;
  window.MEIGrowthLeadsLoaded = true;

  var admin = window.MEIAdmin || {};
  var previousRender = typeof admin.render === "function" ? admin.render : null;
  var API = "https://mei-one-backend.onrender.com/api/admin/growth";
  var sb = function () { return window.MEI_SUPABASE || window.supabaseClient || window.MEISupabase || null; };
  var state = { leads: [], runs: [], events: [] };
  var $ = function (tag, cls, value) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  };
  var fmt = function (v) {
    if (!v) return "—";
    try { return new Date(v).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" }); }
    catch (_) { return "—"; }
  };
  function notice(message, isError) {
    var node = document.getElementById("toast");
    if (node) { node.textContent = message; node.dataset.type = isError ? "error" : "info"; node.hidden = false; }
    else window.alert(message);
  }
  async function request(path, method, payload) {
    var client = sb();
    if (!client) throw new Error("MEI One sign-in session is unavailable.");
    var sessionResult = await client.auth.getSession();
    var token = sessionResult && sessionResult.data && sessionResult.data.session && sessionResult.data.session.access_token;
    if (!token) throw new Error("Your administrator session has expired. Sign in again.");
    var response = await fetch(API + path, {
      method: method || "GET",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      cache: "no-store"
    });
    var data = {};
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) throw new Error(data.detail || data.message || ("Request failed (" + response.status + ")."));
    return data;
  }
  function field(label, type, name, placeholder) {
    var wrap = $("label", "field", label), input = $("input");
    input.type = type || "text"; input.name = name; input.placeholder = placeholder || "";
    wrap.appendChild(input); return wrap;
  }
  function selectField(label, name, options) {
    var wrap = $("label", "field", label), select = $("select"); select.name = name;
    options.forEach(function (item) { var option = $("option", "", item[1]); option.value = item[0]; select.appendChild(option); });
    wrap.appendChild(select); return wrap;
  }
  function button(label, cls, action) {
    var b = $("button", "btn btn-small " + (cls || ""), label); b.type = "button";
    b.addEventListener("click", function () { action(b); }); return b;
  }
  async function load(root) {
    root.replaceChildren($("p", "meta", "Loading Growth & Lead Discovery…"));
    var result = await request("/overview?limit=500");
    state.leads = result.leads || []; state.runs = result.runs || []; state.events = result.events || [];
    render(root, result.counts || {});
  }
  function render(root, counts) {
    root.replaceChildren();
    var intro = $("div", ""); intro.style.padding = "18px";
    intro.appendChild($("p", "meta", "Manage verified business prospects, outreach history, replies and follow-up dates. Public business contacts are for relevant business invitations only. Buyer contacts must be organisational procurement channels or opt-in enquiries."));
    var stats = $("div", "stat-grid");
    [["All prospects", counts.all || state.leads.length], ["Providers", counts.provider || 0], ["Shops / suppliers", counts.shop || 0], ["Buyer enquiries", counts.buyer || 0], ["Awaiting review", counts.new || 0], ["Follow-ups due", counts.follow_up_due || 0], ["Outreach events", state.events.length]].forEach(function (item) {
      var card = $("article", "stat-card"); card.append($("div", "stat-label", item[0]), $("div", "stat-value", item[1])); stats.appendChild(card);
    });
    intro.appendChild(stats);

    var form = $("form", "item"); form.appendChild($("h3", "", "Add a business prospect"));
    var grid = $("div", "grid-2");
    grid.append(
      selectField("Lead type", "lead_type", [["provider", "Service provider"], ["shop", "Shop / supplier"], ["buyer", "Buyer organisation"]]),
      selectField("Source", "source_kind", [["manual", "Manual entry"], ["public_web", "Public business website"], ["partner_referral", "Partner referral"], ["inbound_signup", "Inbound signup"], ["ad_campaign", "Advertising campaign"], ["marketplace_enquiry", "Marketplace enquiry"]]),
      field("Business / organisation", "text", "business_name", "Organisation name"),
      field("Contact person (optional)", "text", "contact_name", "Contact name"),
      field("Business email", "email", "email", "name@business.co.ke"),
      field("Business phone", "tel", "phone", "+254…"),
      field("Website", "url", "website_url", "https://"),
      field("Source page", "url", "source_url", "https://"),
      field("Category / service", "text", "category", "e.g. cleaning, hardware"),
      field("County", "text", "county", "County"),
      field("Town", "text", "town", "Town"),
      selectField("Contact permission", "consent_status", [["unknown", "Unknown — do not contact"], ["public_business_contact", "Published business contact"], ["explicit_opt_in", "Explicit opt-in"], ["not_required", "Organisational enquiry"], ["do_not_contact", "Do not contact"]]),
      field("Internal notes", "text", "notes", "Evidence / context")
    );
    form.appendChild(grid);
    var save = $("button", "btn", "Save prospect"); save.type = "submit"; form.appendChild(save);
    form.addEventListener("submit", async function (event) {
      event.preventDefault(); save.disabled = true;
      try {
        var data = Object.fromEntries(new FormData(form).entries());
        Object.keys(data).forEach(function (key) { if (data[key] === "") delete data[key]; });
        await request("/leads", "POST", data);
        notice("Prospect saved to the review queue."); form.reset(); await load(root);
      } catch (error) { notice(error.message, true); }
      finally { save.disabled = false; }
    });
    intro.appendChild(form);

    var importer = $("section", "item"); importer.append($("h3", "", "Import a verified CSV"), $("p", "meta", "Import business-directory research or opt-in buyer enquiries. Buyer rows without explicit opt-in or a non-personal organisational enquiry are rejected."));
    var fileLabel = $("label", "field", "CSV file"), file = $("input"); file.type = "file"; file.accept = ".csv,text/csv"; fileLabel.appendChild(file); importer.appendChild(fileLabel);
    var importBtn = button("Import CSV", "", async function (b) {
      var chosen = file.files && file.files[0]; if (!chosen) { notice("Choose a CSV file first.", true); return; }
      b.disabled = true;
      try {
        var lines = (await chosen.text()).split(/\r?\n/).filter(Boolean);
        if (lines.length < 2) throw new Error("The CSV has no data rows.");
        function parseLine(line) { var out = [], value = "", quoted = false; for (var i=0;i<line.length;i++){var ch=line[i];if(ch==='"'){if(quoted&&line[i+1]==='"'){value+='"';i++;}else quoted=!quoted;}else if(ch===","&&!quoted){out.push(value.trim());value="";}else value+=ch;}out.push(value.trim());return out;}
        var headers = parseLine(lines[0]).map(function (x) { return x.toLowerCase().replace(/[\s-]+/g, "_"); });
        var rows = lines.slice(1).map(function (line) { var cells=parseLine(line), row={};headers.forEach(function(h,i){row[h]=cells[i]||"";});return row; }).filter(function(row){return Object.values(row).some(Boolean);}).map(function(row){
          var type=row.lead_type||row.type||"provider"; if(type==="supplier"||type==="shop_supplier")type="shop"; if(type==="buyer_enquiry")type="buyer";
          return {lead_type:type,source_kind:"public_web",source_provider:row.source_provider||row.source||"csv_import",business_name:row.business_name||row.business||row.organisation||row.organization||row.name,email:row.email||row.business_email,phone:row.phone||row.business_phone,website_url:row.website_url||row.website,source_url:row.source_url||row.source_page,category:row.category||row.service,county:row.county,town:row.town||row.city,country_code:row.country_code||"KE",consent_status:row.consent_status||row.permission||"unknown",notes:row.notes||row.description};
        });
        if (rows.length > 250) throw new Error("Import is limited to 250 rows per batch.");
        var result = await request("/leads/import", "POST", rows);
        notice("CSV import finished: " + result.inserted + " added, " + result.duplicates + " duplicates skipped, " + result.rejected + " rejected.");
        file.value = ""; await load(root);
      } catch (error) { notice(error.message, true); }
      finally { b.disabled = false; }
    });
    importer.appendChild(importBtn); intro.appendChild(importer);

    var heading = $("div", "panel-header"); heading.append($("h3", "", "Prospect review queue"), $("span", "", "Administrator only")); intro.appendChild(heading);
    var filters = $("div", "grid-2");
    var type = selectField("Type", "type", [["all","All types"],["provider","Providers"],["shop","Shops / suppliers"],["buyer","Buyer organisations"]]).querySelector("select");
    var status = selectField("Status", "status", [["all","All statuses"],["new","New"],["reviewed","Reviewed"],["qualified","Qualified"],["contacted","Contacted"],["converted","Converted"],["dismissed","Dismissed"]]).querySelector("select");
    var search = $("input"); search.type = "search"; search.placeholder = "Search organisation, category, town, email…";
    filters.append(type, status, search); intro.appendChild(filters);
    var list = $("div", "list"); intro.appendChild(list);

    async function updateLead(id, patch) { await request("/leads/" + encodeURIComponent(id), "PATCH", patch); await load(root); }
    function paint() {
      list.replaceChildren();
      var q = search.value.trim().toLowerCase();
      var rows = state.leads.filter(function (x) {
        return (type.value === "all" || x.lead_type === type.value) && (status.value === "all" || x.lead_status === status.value) &&
          (!q || [x.business_name,x.contact_name,x.email,x.phone,x.category,x.town,x.county].join(" ").toLowerCase().includes(q));
      });
      if (!rows.length) { list.appendChild($("div","empty-state","No matching prospects. Add a prospect or import a verified CSV.")); return; }
      rows.forEach(function (lead) {
        var card = $("article", "item"), top = $("div", "item-top");
        top.append($("div", "title", lead.business_name || lead.contact_name || lead.email || "Unnamed prospect"), $("span", "chip", (lead.lead_status || "new").replace(/_/g, " ")));
        card.appendChild(top);
        card.appendChild($("div", "meta", [lead.lead_type,lead.category,lead.town,lead.county,lead.country_code].filter(Boolean).join(" · ")));
        card.appendChild($("div", "meta", [lead.email,lead.phone,lead.website_url].filter(Boolean).join(" · ") || "No contact details"));
        card.appendChild($("div", "meta", "Source: " + (lead.source_provider || "manual") + " · Permission: " + (lead.consent_status || "unknown") + " · Added: " + fmt(lead.created_at)));
        if (lead.source_url) { var source=$("a","","View source");source.href=lead.source_url;source.target="_blank";source.rel="noopener noreferrer";card.appendChild(source); }
        if (lead.notes) card.appendChild($("p","meta",lead.notes));
        var statusSelect=$("select");["new","reviewed","qualified","contacted","converted","dismissed"].forEach(function(v){var op=$("option","",v.replace(/_/g," "));op.value=v;op.selected=lead.lead_status===v;statusSelect.appendChild(op);});
        statusSelect.setAttribute("aria-label","Update prospect status");
        statusSelect.addEventListener("change",async function(){statusSelect.disabled=true;try{await updateLead(lead.id,{lead_status:statusSelect.value});notice("Prospect status updated.");}catch(e){notice(e.message,true);statusSelect.disabled=false;}});
        var follow = $("input"); follow.type="datetime-local"; follow.setAttribute("aria-label","Next follow-up"); if(lead.next_follow_up_at)follow.value=new Date(lead.next_follow_up_at).toISOString().slice(0,16);
        var actions=$("div","actions");actions.appendChild(statusSelect);actions.appendChild(follow);
        actions.appendChild(button("Save follow-up","btn-outline",async function(b){b.disabled=true;try{if(follow.value){await request("/leads/"+encodeURIComponent(lead.id)+"/events","POST",{event_type:"follow_up_scheduled",channel:"email",occurred_at:new Date(follow.value).toISOString(),body_excerpt:"Follow-up reminder scheduled."});}else{await updateLead(lead.id,{next_follow_up_at:null});}notice("Follow-up date saved.");}catch(e){notice(e.message,true);}finally{b.disabled=false;}}));
        actions.appendChild(button("Log email sent","btn-outline",async function(b){var thread=window.prompt("Optional Gmail thread ID (for future reply matching):","");if(thread===null)return; b.disabled=true;try{await request("/leads/"+encodeURIComponent(lead.id)+"/events","POST",{event_type:"email_sent",channel:"email",recipient_email:lead.email||null,subject:"MEI One business invitation",gmail_thread_id:thread||null});notice("Outreach event recorded. This action does not send email.");await load(root);}catch(e){notice(e.message,true);}finally{b.disabled=false;}}));
        actions.appendChild(button("Log reply","btn-outline",async function(b){var classification=window.prompt("Classify reply: interested, not_interested, needs_information, quotation_request, partnership, out_of_office, complaint, unsubscribe, other","interested");if(classification===null)return;var excerpt=window.prompt("Short reply summary (do not paste sensitive information):","");if(excerpt===null)return;b.disabled=true;try{await request("/leads/"+encodeURIComponent(lead.id)+"/events","POST",{event_type:"reply_classified",channel:"email",classification:classification,body_excerpt:excerpt});notice("Reply classification saved.");await load(root);}catch(e){notice(e.message,true);}finally{b.disabled=false;}}));
        actions.appendChild(button("Do not contact","btn-danger",async function(b){if(!window.confirm("Mark this organisation as do not contact? Further outreach should stop."))return;b.disabled=true;try{await updateLead(lead.id,{consent_status:"do_not_contact"});notice("Do-not-contact restriction saved.");}catch(e){notice(e.message,true);}finally{b.disabled=false;}}));
        card.appendChild(actions);list.appendChild(card);
      });
    }
    type.addEventListener("change",paint);status.addEventListener("change",paint);search.addEventListener("input",paint);paint();

    var events = $("section", "item"); events.style.marginTop = "20px"; events.appendChild($("h3","","Recent outreach activity"));
    if (!state.events.length) events.appendChild($("div","empty-state","No outreach events recorded yet."));
    state.events.slice(0,30).forEach(function (event) {
      var lead=state.leads.find(function(x){return x.id===event.lead_id;});
      events.appendChild($("div","meta",[(lead&&lead.business_name)||event.recipient_email||"Prospect",event.event_type,event.classification||"",event.subject||"",fmt(event.occurred_at)].filter(Boolean).join(" · ")));
    });
    intro.appendChild(events);
    var discovery = $("div", "item");
    discovery.append($("strong","","Automated discovery and mailbox sync"),$("p","meta","The admin pipeline and backend API are active. Automated web discovery and Gmail reply synchronization are not enabled: the Firecrawl/Apollo and Gmail connector credentials are not configured inside the Render service. No messages are sent automatically."));
    intro.appendChild(discovery);
    root.appendChild(intro);
  }

  admin.render = function (name, body, titleEl) {
    if (name === "leads") {
      if (titleEl) titleEl.textContent = "Growth & lead discovery";
      load(body).catch(function (error) {
        console.error("MEI Growth & Lead Discovery:", error);
        body.replaceChildren($("div","empty-state","Could not load growth records: " + (error.message || "Unknown error")));
      });
      return true;
    }
    return previousRender ? previousRender.apply(this, arguments) : false;
  };
  window.MEIAdmin = admin;
})(window, document);
