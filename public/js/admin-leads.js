/* MEI One Growth & Lead Discovery admin console.
   Admin-only prospect management. Does not send messages or scrape personal data. */
(function(window,document){
  "use strict";
  if(window.MEIGrowthLeadsLoaded)return;
  window.MEIGrowthLeadsLoaded=true;
  var admin=window.MEIAdmin||{};
  var previousRender=typeof admin.render==="function"?admin.render:null;
  var sb=function(){return window.MEI_SUPABASE||window.supabaseClient||window.MEISupabase||null;};
  var state={type:"all",status:"all",query:"",rows:[],runs:[]};
  var $=function(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined&&txt!==null)n.textContent=String(txt);return n;};
  var esc=function(v){return v==null||v===""?"—":String(v);};
  var fmt=function(v){if(!v)return "—";try{return new Date(v).toLocaleString("en-KE",{dateStyle:"medium",timeStyle:"short"});}catch(_){return "—";}};
  var notice=function(msg,isError){var n=document.getElementById("toast");if(n){n.textContent=msg;n.dataset.type=isError?"error":"info";n.hidden=false;}else window.alert(msg);};
  function field(label,type,name,placeholder){var wrap=$("label","field",label);var input=$(type==="textarea"?"textarea":"input");if(type!=="textarea")input.type=type||"text";input.name=name;input.placeholder=placeholder||"";if(type==="textarea")input.rows=2;wrap.appendChild(input);return wrap;}
  function selectField(label,name,options){var wrap=$("label","field",label),s=$("select");s.name=name;options.forEach(function(o){var op=$("option","",o[1]);op.value=o[0];s.appendChild(op);});wrap.appendChild(s);return wrap;}
  function btn(label,cls,fn){var b=$("button","btn btn-small "+(cls||""),label);b.type="button";b.addEventListener("click",function(){fn(b);});return b;}
  async function load(root){
    var client=sb();if(!client)throw new Error("Supabase client is unavailable.");
    root.replaceChildren($("p","meta","Loading lead records…"));
    var [leads,runs]=await Promise.all([
      client.from("growth_prospect_leads").select("*").order("created_at",{ascending:false}).limit(500),
      client.from("growth_lead_discovery_runs").select("*").order("created_at",{ascending:false}).limit(20)
    ]);
    if(leads.error)throw leads.error;if(runs.error)throw runs.error;
    state.rows=leads.data||[];state.runs=runs.data||[];render(root);
  }
  function render(root){
    root.replaceChildren();
    var intro=$("div","");intro.style.padding="18px";
    intro.appendChild($("p","meta","Build a reviewed pipeline of potential providers, shops and buyers. Public-web discovery is limited to business information; buyer contacts must come from opt-in enquiries, registrations or approved campaigns."));
    var stats=$("div","stat-grid");
    [["All leads",state.rows.length],["Providers",state.rows.filter(x=>x.lead_type==="provider").length],["Shops",state.rows.filter(x=>x.lead_type==="shop").length],["Buyer enquiries",state.rows.filter(x=>x.lead_type==="buyer").length],["Awaiting review",state.rows.filter(x=>x.lead_status==="new").length],["Discovery runs",state.runs.length]].forEach(function(x){var c=$("article","stat-card");c.append($("div","stat-label",x[0]),$("div","stat-value",x[1]));stats.appendChild(c);});
    intro.appendChild(stats);
    var callout=$("div","item");callout.append($("strong","","Discovery connectors"),$("p","meta","Firecrawl/Apollo are not currently available to this runtime. Lead capture and review are ready; automated web discovery will remain inactive until a connector is callable. No automated outreach is enabled."));
    intro.appendChild(callout);
    var form=$("form","item");form.appendChild($("h3","","Add a prospect"));
    var grid=$("div","grid-2");
    grid.append(selectField("Lead type","lead_type",[["provider","Service provider"],["shop","Shop / supplier"],["buyer","Buyer enquiry"]]));
    grid.append(selectField("Source","source_kind",[["manual","Manual entry"],["public_web","Public business website"],["partner_referral","Partner referral"],["inbound_signup","Inbound signup"],["ad_campaign","Advertising campaign"],["marketplace_enquiry","Marketplace enquiry"]]));
    grid.append(field("Business / organisation name","text","business_name","Business name"));
    grid.append(field("Contact person (optional)","text","contact_name","Contact name"));
    grid.append(field("Business email / opted-in email","email","email","name@business.co.ke"));
    grid.append(field("Business phone / opted-in phone","tel","phone","+254…"));
    grid.append(field("Website","url","website_url","https://"));
    grid.append(field("Source page URL","url","source_url","https://"));
    grid.append(field("Category / service","text","category","e.g. plumbing, hardware"));
    grid.append(field("County","text","county","County"));
    grid.append(field("Town","text","town","Town"));
    grid.append(selectField("Contact permission","consent_status",[["unknown","Unknown — do not contact"],["public_business_contact","Public business contact"],["explicit_opt_in","Explicit opt-in"],["not_required","Not required"],["do_not_contact","Do not contact"]]));
    grid.append(field("Short notes","textarea","notes","Context, source evidence, or buyer request"));
    form.appendChild(grid);
    var submit=$("button","btn","Save prospect");submit.type="submit";form.appendChild(submit);
    form.addEventListener("submit",async function(ev){
      ev.preventDefault();submit.disabled=true;
      try{
        var data=Object.fromEntries(new FormData(form).entries());
        if(!data.business_name.trim()&&!data.email.trim()&&!data.phone.trim())throw new Error("Add a business name or a contact identifier.");
        if(data.lead_type==="buyer"&&!["explicit_opt_in","not_required"].includes(data.consent_status))throw new Error("Buyer leads must be an opt-in enquiry or marked not required. Do not import scraped consumer contacts.");
        if(data.lead_type!=="buyer"&&data.source_kind==="public_web"&&data.consent_status==="unknown")data.consent_status="public_business_contact";
        data.country_code="KE";data.lead_score=0;
        var dedupe=(data.website_url||data.email||data.phone||data.business_name).toLowerCase().trim().replace(/^https?:\/\//,"").replace(/\/$/,"").replace(/\s+/g,"");
        data.dedupe_key=dedupe;
        var result=await sb().from("growth_prospect_leads").insert(data);
        if(result.error)throw result.error;
        notice("Prospect saved to the review queue.");form.reset();await load(root);
      }catch(e){notice(e.message||"Could not save prospect.",true);}
      finally{submit.disabled=false;}
    });
    intro.appendChild(form);
    var importer=$("section","item");importer.appendChild($("h3","","Import discovery report (CSV)"));
    importer.appendChild($("p","meta","Upload a CSV from a verified business-directory research report. Preview and validate rows before importing. Duplicate leads are skipped; buyer contacts require explicit opt-in or a non-personal organisational enquiry."));
    var fileLabel=$("label","field","CSV file"),fileInput=$("input");fileInput.type="file";fileInput.accept=".csv,text/csv";fileLabel.appendChild(fileInput);importer.appendChild(fileLabel);
    var previewBtn=btn("Preview CSV","btn-outline",previewCsv),importBtn=btn("Import valid rows","",importCsv);importBtn.disabled=true;importer.append(previewBtn,importBtn);
    var previewBox=$("div","meta","No file previewed.");importer.appendChild(previewBox);intro.appendChild(importer);
    var csvRows=[];
    function parseCsv(text){var rows=[],row=[],cell="",quoted=false;for(var i=0;i<text.length;i++){var ch=text[i],next=text[i+1];if(quoted){if(ch==='"'&&next==='"'){cell+='"';i++;}else if(ch==='"')quoted=false;else cell+=ch;}else if(ch==='"')quoted=true;else if(ch===","){row.push(cell);cell="";}else if(ch==="\n"||ch==="\r"){if(ch==="\r"&&next==="\n")i++;row.push(cell);if(row.some(function(v){return v.trim()!=="";}))rows.push(row);row=[];cell="";}else cell+=ch;}row.push(cell);if(row.some(function(v){return v.trim()!=="";}))rows.push(row);if(!rows.length)return [];var headers=rows.shift().map(function(h){return h.trim().toLowerCase().replace(/[\s-]+/g,"_");});return rows.map(function(values){var o={};headers.forEach(function(h,i){o[h]=(values[i]||"").trim();});return o;});}
    function csvValue(o,keys){for(var i=0;i<keys.length;i++){if(o[keys[i]])return o[keys[i]];}return "";}
    async function previewCsv(){var file=fileInput.files&&fileInput.files[0];if(!file){notice("Choose a CSV file first.",true);return;}previewBtn.disabled=true;importBtn.disabled=true;try{var parsed=parseCsv(await file.text());csvRows=[];var rejected=0;parsed.forEach(function(o){var type=csvValue(o,["lead_type","type"]).toLowerCase()||"provider";if(type==="shop_supplier"||type==="supplier")type="shop";if(type==="buyer_enquiry"||type==="buyer_enquiry")type="buyer";if(!["provider","shop","buyer"].includes(type)){rejected++;return;}var consent=csvValue(o,["consent_status","permission"]).toLowerCase()||"unknown";var row={lead_type:type,source_kind:"public_web",source_provider:csvValue(o,["source_provider","source"])||"csv_import",business_name:csvValue(o,["business_name","business","organisation","organization","name"]),contact_name:csvValue(o,["contact_name","contact"]),email:csvValue(o,["email","business_email"]),phone:csvValue(o,["phone","business_phone"]),website_url:csvValue(o,["website_url","website","url"]),source_url:csvValue(o,["source_url","source_page"]),category:csvValue(o,["category","service"]),county:csvValue(o,["county"]),town:csvValue(o,["town","city"]),country_code:csvValue(o,["country_code"])||"KE",consent_status:consent,notes:csvValue(o,["notes","description"]),lead_score:0};if(!row.business_name&&!row.email&&!row.phone){rejected++;return;}if(type==="buyer"&&! ["explicit_opt_in","not_required"].includes(consent)){rejected++;return;}if(type!=="buyer"&&consent==="unknown")row.consent_status="public_business_contact";row.dedupe_key=(row.website_url||row.email||row.phone||row.business_name).toLowerCase().trim().replace(/^https?:\/\//,"").replace(/\/$/,"").replace(/\s+/g,"");csvRows.push(row);});previewBox.replaceChildren($("p","meta",parsed.length+" data rows found · "+csvRows.length+" valid · "+rejected+" rejected. Import uses duplicate-safe upsert/ignore."));var sample=csvRows.slice(0,5);sample.forEach(function(r){previewBox.appendChild($("div","meta",[r.lead_type,r.business_name,r.category,r.town,r.website_url].filter(Boolean).join(" · ")));});if(csvRows.length>0)importBtn.disabled=false;}catch(e){previewBox.textContent="CSV could not be read: "+e.message;notice("CSV preview failed.",true);}finally{previewBtn.disabled=false;}}
    async function importCsv(){if(!csvRows.length)return;importBtn.disabled=true;try{var client=sb(),keys=csvRows.map(function(r){return r.dedupe_key;}).filter(Boolean),existing=[];for(var start=0;start<keys.length;start+=100){var chunk=keys.slice(start,start+100);var found=await client.from("growth_prospect_leads").select("lead_type,dedupe_key").in("dedupe_key",chunk);if(found.error)throw found.error;existing=existing.concat(found.data||[]);}var seen=new Set(existing.map(function(r){return r.lead_type+"|"+r.dedupe_key;})),fresh=csvRows.filter(function(r){var k=r.lead_type+"|"+r.dedupe_key;if(seen.has(k))return false;seen.add(k);return true;}),added=0;for(var start=0;start<fresh.length;start+=50){var batch=fresh.slice(start,start+50);var result=await client.from("growth_prospect_leads").insert(batch);if(result.error)throw result.error;added+=batch.length;}notice("CSV import completed. New rows: "+added+". Existing duplicates were skipped.");csvRows=[];fileInput.value="";previewBox.textContent="Import complete.";await load(root);}catch(e){notice("Import failed: "+(e.message||"Unknown error"),true);importBtn.disabled=false;}}
    var heading=$("div","panel-header");heading.append($("h3","","Prospect review queue"),$("span","","Admin only"));
    intro.appendChild(heading);
    var filters=$("div","grid-2");
    var type=selectField("Lead type","filter_type",[["all","All types"],["provider","Providers"],["shop","Shops / suppliers"],["buyer","Buyer enquiries"]]).querySelector("select");
    var status=selectField("Status","filter_status",[["all","All statuses"],["new","New"],["reviewed","Reviewed"],["qualified","Qualified"],["contacted","Contacted"],["converted","Converted"],["dismissed","Dismissed"]]).querySelector("select");
    var search=$("input");search.type="search";search.placeholder="Search name, category, town, email…";search.setAttribute("aria-label","Search prospects");
    filters.append(type,status,search);intro.appendChild(filters);
    var list=$("div","list");intro.appendChild(list);
    function paint(){
      list.replaceChildren();
      var q=search.value.trim().toLowerCase();
      var rows=state.rows.filter(function(x){return (type.value==="all"||x.lead_type===type.value)&&(status.value==="all"||x.lead_status===status.value)&&(!q||[x.business_name,x.contact_name,x.email,x.phone,x.category,x.town,x.county].join(" ").toLowerCase().includes(q));});
      if(!rows.length){list.appendChild($("div","empty-state","No matching prospects. Add a prospect above or run discovery when a connector is available."));return;}
      rows.forEach(function(x){
        var card=$("article","item"),top=$("div","item-top");
        top.append($("div","title",x.business_name||x.contact_name||x.email||"Unnamed prospect"),$("span","chip",x.lead_status.replace(/_/g," ")));
        card.appendChild(top);
        card.appendChild($("div","meta",[x.lead_type,x.category,x.town,x.county,x.country_code].filter(Boolean).join(" · ")));
        card.appendChild($("div","meta",[x.email,x.phone,x.website_url].filter(Boolean).join(" · ")||"No contact details"));
        card.appendChild($("div","meta","Source: "+esc(x.source_provider)+" · Permission: "+esc(x.consent_status)+" · Added: "+fmt(x.created_at)));
        if(x.source_url){var a=$("a","","View source");a.href=x.source_url;a.target="_blank";a.rel="noopener noreferrer";card.appendChild(a);}
        if(x.notes)card.appendChild($("p","meta",x.notes));
        var actions=$("div","actions"),st=$("select");["new","reviewed","qualified","contacted","converted","dismissed"].forEach(function(v){var op=$("option","",v.replace(/_/g," "));op.value=v;op.selected=x.lead_status===v;st.appendChild(op);});
        st.setAttribute("aria-label","Update lead status");st.addEventListener("change",async function(){st.disabled=true;try{var update={lead_status:st.value};if(["reviewed","qualified","contacted","converted"].includes(st.value)){update.reviewed_by=(await sb().auth.getUser()).data.user.id;update.reviewed_at=new Date().toISOString();}var r=await sb().from("growth_prospect_leads").update(update).eq("id",x.id);if(r.error)throw r.error;notice("Lead status updated.");await load(root);}catch(e){notice(e.message||"Update failed.",true);st.disabled=false;}});
        actions.append(st);
        actions.append(btn("Add note","btn-outline",async function(){var note=window.prompt("Add an internal review note:",x.notes||"");if(note===null)return;var r=await sb().from("growth_prospect_leads").update({notes:note}).eq("id",x.id);if(r.error)notice(r.error.message,true);else{notice("Note saved.");await load(root);}}));
        card.appendChild(actions);list.appendChild(card);
      });
    }
    type.addEventListener("change",paint);status.addEventListener("change",paint);search.addEventListener("input",paint);paint();
    var runs=$("section","");runs.style.marginTop="22px";runs.appendChild($("h3","","Recent discovery activity"));
    if(!state.runs.length)runs.appendChild($("div","empty-state","No discovery runs yet. Connector activation is pending."));
    state.runs.forEach(function(r){runs.appendChild($("div","meta",[r.source_provider,r.lead_type,r.location,r.category,r.run_status,"Created "+fmt(r.created_at),"New "+r.leads_created,"Duplicates "+r.duplicates_skipped].filter(Boolean).join(" · ")));});
    intro.appendChild(runs);root.appendChild(intro);
  }
  admin.render=function(name,body,titleEl){
    if(name==="leads"){if(titleEl)titleEl.textContent="Growth & lead discovery";load(body).catch(function(e){console.error("MEI growth leads:",e);body.replaceChildren($("div","empty-state","Could not load lead discovery: "+(e.message||"Unknown error")));});return true;}
    if(previousRender)return previousRender.apply(this,arguments);
    return false;
  };
  window.MEIAdmin=admin;
})(window,document);
