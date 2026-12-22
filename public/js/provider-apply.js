/* ============================================================
   MEI ONE — UNIFIED PROVIDER APPLICATION
   Uses the existing partner_applications workflow.
   Category choices and document requirements come from Supabase.
   ============================================================ */
(function () {
  "use strict";

  const sb = window.MEI_SUPABASE || window.supabaseClient;
  const $ = id => document.getElementById(id);
  const form = $("applyForm");
  if (!form) return;

  const message = $("message");
  const submitBtn = $("submitBtn");
  const submitText = $("submitBtnText");
  const catalogue = $("serviceCatalogue");
  const documents = $("documentRequirements");
  const selected = new Map();
  let categories = [];
  let busy = false;

  // Do not let a package change strand an application with more categories
  // than its database-enforced package limit.
  const packageSelect = $("providerPackage");
  packageSelect.addEventListener("change", () => {
    if (packageSelect.value === "BASIC" && selected.size > 1) {
      packageSelect.value = "PROFESSIONAL";
      notify(
        "Basic includes one service category. Keep Professional or choose Business to list multiple categories.",
        "error"
      );
    }
  });

  const DOC_LABELS = {
    identity_document: "National ID or passport",
    trade_or_epra_certificate: "Trade / EPRA certificate",
    pest_control_licence: "Pest control licence",
    security_licence: "Security service licence",
    good_conduct_certificate: "Certificate of good conduct",
    professional_registration: "Professional registration evidence",
    professional_certificate: "Professional certificate",
    trade_or_professional_certificate: "Trade or professional certificate",
    first_aid_or_care_certificate: "First aid / care certificate",
    driving_licence: "Driving licence",
    vehicle_registration: "Vehicle registration document",
    vehicle_insurance_or_inspection: "Vehicle insurance / inspection",
    business_registration_or_authorisation: "Business registration / authorisation",
    professional_or_trade_certificate: "Professional / trade certificate",
    professional_registration: "Professional registration",
    drone_operator_certificate: "Drone operator certificate",
    drone_operation_authorisation: "Drone operation authorisation",
    property_ownership_or_management_authority: "Property ownership / management authority",
    trade_or_safety_certificate: "Trade / safety certificate",
    commissioner_appointment: "Commissioner appointment evidence",
    professional_or_appointment_evidence: "Professional / appointment evidence",
    professional_practising_certificate: "Current practising certificate",
    veterinary_practising_certificate: "Veterinary practising certificate",
    recognised_nutrition_qualification: "Recognised nutrition qualification",
    tree_work_safety_certificate: "Tree-work safety certificate",
    kra_pin_certificate: "KRA PIN certificate",
    professional_or_training_certificate: "Professional / training certificate"
  };

  function notify(text, type) {
    message.textContent = text;
    message.className = type || "info";
    message.scrollIntoView({behavior:"smooth",block:"nearest"});
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, c => ({
      "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
    })[c]);
  }

  function selectedIds() {
    return Array.from(selected.keys());
  }

  function renderCatalogue() {
    const groups = new Map();
    categories.forEach(item => {
      const key = item.category_group || "Other services";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    catalogue.replaceChildren();

    const search = document.createElement("input");
    search.type = "search";
    search.id = "serviceSearch";
    search.placeholder = "Search all provider services…";
    search.setAttribute("aria-label","Search provider services");
    search.className = "catalogue-search";
    catalogue.appendChild(search);

    const count = document.createElement("p");
    count.className = "field-hint";
    count.id = "selectedCount";
    count.textContent = "0 services selected";
    catalogue.appendChild(count);

    const list = document.createElement("div");
    list.className = "catalogue-groups";
    groups.forEach((items, groupName) => {
      const section = document.createElement("section");
      section.className = "catalogue-group";
      const heading = document.createElement("h3");
      heading.textContent = groupName + " (" + items.length + ")";
      section.appendChild(heading);
      const grid = document.createElement("div");
      grid.className = "catalogue-options";
      items.forEach(item => {
        const label = document.createElement("label");
        label.className = "catalogue-option";
        label.dataset.search = (item.subservice_name + " " + groupName + " " + item.subservice_code).toLowerCase();
        const check = document.createElement("input");
        check.type = "checkbox";
        check.value = item.id;
        check.addEventListener("change", () => {
          if (check.checked && $("providerPackage").value === "BASIC" && selected.size >= 1) {
            check.checked = false;
            notify("The Basic package includes one service category. Choose Professional or Business to list multiple categories.","error");
            return;
          }
          if (check.checked) selected.set(item.id,item);
          else selected.delete(item.id);
          count.textContent = selected.size + " service" + (selected.size===1?"":"s") + " selected";
          renderDocuments();
        });
        const copy = document.createElement("span");
        copy.innerHTML = "<strong>" + escapeHtml(item.subservice_name) + "</strong>" +
          (item.requires_verification ? '<small class="verification-note">Additional verification required</small>' : "");
        label.append(check,copy);
        grid.appendChild(label);
      });
      section.appendChild(grid);
      list.appendChild(section);
    });
    catalogue.appendChild(list);

    search.addEventListener("input", () => {
      const q = search.value.trim().toLowerCase();
      list.querySelectorAll(".catalogue-option").forEach(node => {
        node.hidden = !!q && !node.dataset.search.includes(q);
      });
      list.querySelectorAll(".catalogue-group").forEach(node => {
        node.hidden = !Array.from(node.querySelectorAll(".catalogue-option")).some(x=>!x.hidden);
      });
    });
  }

  function renderDocuments() {
    documents.replaceChildren();
    const required = new Set();
    selected.forEach(item => (item.required_documents || ["identity_document"]).forEach(doc => required.add(doc)));
    if (!required.size) {
      documents.textContent = "Select one or more services to see the documents required for your application.";
      return;
    }
    const intro = document.createElement("p");
    intro.className = "field-hint";
    intro.textContent = "Upload the evidence requested for the selected services. PDF, JPG or PNG only; maximum 10 MB per file. Documents are private and reviewed by MEI One.";
    documents.appendChild(intro);
    Array.from(required).sort().forEach(docType => {
      const label = document.createElement("label");
      label.className = "document-upload";
      const title = document.createElement("strong");
      title.textContent = DOC_LABELS[docType] || docType.replace(/_/g," ");
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png";
      input.dataset.documentType = docType;
      input.required = true;
      label.append(title,input);
      documents.appendChild(label);
    });
  }

  async function loadCatalogue() {
    if (!sb) throw new Error("Supabase client did not initialise. Check js/config.js.");
    const {data,error} = await sb.from("service_subservices")
      .select("id,subservice_code,subservice_name,category_group,description,icon,requires_verification,required_documents")
      .eq("provider_registration_enabled",true)
      .order("category_group",{ascending:true})
      .order("display_order",{ascending:true});
    if (error) throw error;
    categories = data || [];
    if (!categories.length) throw new Error("The provider service catalogue is not available yet.");
    renderCatalogue();
    renderDocuments();
  }

  function setLoading(value) {
    busy = value;
    submitBtn.disabled = value;
    submitBtn.classList.toggle("loading",value);
    submitText.textContent = value ? "Submitting application and evidence…" : "Submit Application";
  }

  function experienceYears(value) {
    const n = parseInt(String(value||""),10);
    return Number.isFinite(n) ? n : null;
  }

  async function requireSignedInUser(email) {
    const { data, error } = await sb.auth.getUser();
    if (error) throw error;
    const user = data && data.user;
    if (!user) throw new Error("Please sign in to your MEI One account before submitting a provider application.");
    const accountEmail = String(user.email || "").toLowerCase();
    if (accountEmail && accountEmail !== email) {
      throw new Error("The application email must match the signed-in MEI One account.");
    }
    return user;
  }

  async function uploadEvidence(user,applicationId) {
    const inputs = Array.from(documents.querySelectorAll("input[type=file][data-document-type]"));
    const filesByType = new Map();
    inputs.forEach(input => {
      if (input.files && input.files[0]) filesByType.set(input.dataset.documentType,input.files[0]);
    });

    const requirements = new Set();
    selected.forEach(item => (item.required_documents||["identity_document"]).forEach(doc=>requirements.add(doc)));
    for (const type of requirements) {
      const file = filesByType.get(type);
      if (!file) throw new Error("Please upload: " + (DOC_LABELS[type]||type) + ".");
      if (!["application/pdf","image/jpeg","image/png"].includes(file.type)) throw new Error("Unsupported file type for " + type + ". Use PDF, JPG or PNG.");
      if (file.size > 10*1024*1024) throw new Error("Each document must be 10 MB or smaller.");
    }

    for (const [subserviceId,item] of selected.entries()) {
      for (const type of item.required_documents||["identity_document"]) {
        const file = filesByType.get(type);
        const ext = file.name.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g,"") || "bin";
        const path = user.id + "/" + applicationId + "/" + subserviceId + "/" + type + "-" + Date.now() + "." + ext;
        const {error:uploadError} = await sb.storage.from("provider-verification").upload(path,file,{
          contentType:file.type,upsert:false
        });
        if (uploadError) throw uploadError;
        const {error:rowError} = await sb.from("provider_application_documents").insert({
          application_id:applicationId,
          subservice_id:subserviceId,
          document_type:type,
          storage_bucket:"provider-verification",
          storage_path:path,
          original_filename:file.name.slice(0,255),
          mime_type:file.type,
          file_size:file.size,
          review_status:"pending"
        });
        if (rowError) throw rowError;
      }
    }
  }

  form.addEventListener("submit",async event=>{
    event.preventDefault();
    if (busy) return;
    if (!sb) return notify("Supabase is unavailable. Refresh and try again.","error");
    if (!form.reportValidity()) return;
    if (!selected.size) return notify("Select at least one service category.","error");

    const email=$("email").value.trim().toLowerCase();
    const fullName=$("fullName").value.trim();
    const phone=$("phone").value.trim();
    const city=$("city").value.trim();
    const businessName=$("businessName").value.trim();
    const experience=$("experience").value;
    const bio=$("bio").value.trim();
    const terms=$("terms").checked;

    if (!/^\+?[0-9\s-]{9,15}$/.test(phone)) return notify("Enter a valid phone number.","error");
    if (!terms) return notify("Please accept the Terms and Privacy Policy.","error");

    setLoading(true);
    notify("Creating your provider application, uploading private verification documents and preparing your one-off setup payment…","info");

    let applicationId = null;
    try {
      const user = await requireSignedInUser(email);
      const serviceNames = Array.from(selected.values()).map(x=>x.subservice_name);
      const details = [
        "Selected services: " + serviceNames.join(", "),
        "Experience: " + experience,
        bio ? "Provider profile: " + bio : ""
      ].filter(Boolean).join("\n").slice(0,4000);

      const packageCode = $("providerPackage").value;
      if (!["BASIC","PROFESSIONAL","BUSINESS"].includes(packageCode)) {
        throw new Error("Choose a valid provider setup package.");
      }
      if (packageCode === "BASIC" && selected.size > 1) {
        throw new Error("Basic includes one service category. Choose Professional or Business for multiple categories.");
      }

      const {data:app,error:appError} = await sb.from("partner_applications").insert({
        user_id:user.id,
        partner_type:"service_provider",
        provider_package_code:packageCode,
        full_name:fullName,
        business_name:businessName||null,
        phone,email,location:city,
        experience_years:experienceYears(experience),
        details:details.slice(0,1000),consent:true
      }).select("id").single();
      if (appError) throw appError;
      applicationId = app.id;

      const rows = Array.from(selected.keys()).map(id=>({application_id:applicationId,subservice_id:id}));
      const {error:categoryError} = await sb.from("partner_application_subservices").insert(rows);
      if (categoryError) throw categoryError;

      await uploadEvidence(user,applicationId);

      // Start the one-off setup payment immediately after the application and
      // required private evidence have been saved. The backend reads the fee
      // snapshot from the database and prevents duplicate active STK attempts.
      const {data:sessionData,error:sessionError}=await sb.auth.getSession();
      if(sessionError) throw sessionError;
      if(!sessionData?.session?.access_token) throw new Error("Your sign-in session expired. Sign in again to start the setup payment.");
      const paymentResponse=await fetch("https://mei-one-backend.onrender.com/api/providers/setup-payment",{
        method:"POST",
        headers:{"Content-Type":"application/json","Authorization":"Bearer "+sessionData.session.access_token},
        body:JSON.stringify({application_id:applicationId,phone_number:phone})
      });
      const paymentData=await paymentResponse.json().catch(()=>({}));
      if(!paymentResponse.ok||paymentData.success!==true){
        throw new Error(paymentData.detail||paymentData.message||paymentData.error||"The application was saved, but the M-Pesa prompt could not be started. Use the application status page to retry.");
      }

      form.hidden = true;
      document.querySelector(".steps").hidden = true;
      $("successPanel").classList.add("visible");
      $("successPanel").querySelector("p").textContent =
        "Your application and required evidence have been received. An M-Pesa STK prompt for KES " +
        Number(paymentData.amount||0).toLocaleString("en-KE") +
        " has been sent to " + phone + ". Enter your M-Pesa PIN to complete payment. Your provider application will be automatically approved only after Safaricom confirms successful payment. Selected service categories remain pending until their required evidence is verified and approved. No commission is deducted from completed service earnings.";
      notify("Application submitted. M-Pesa STK Push sent — complete the payment on your phone.","success");
    } catch(error) {
      console.error("MEI One provider application:",error);
      if(applicationId){
        // The application and evidence are already saved. Do not let the user
        // submit a duplicate application when Daraja is temporarily unavailable.
        form.hidden=true;
        document.querySelector(".steps").hidden=true;
        $("successPanel").classList.add("visible");
        $("successPanel").querySelector("h2").textContent="Application saved — payment pending";
        $("successPanel").querySelector("p").textContent=
          "Your provider application and private evidence have been saved. The M-Pesa prompt could not be confirmed: "+
          (error.message||"payment initiation is temporarily unavailable.")+
          " Open the application status page to check the payment state and safely retry if the previous attempt was not accepted.";
        notify("Application saved. Use the status page to retry or check the M-Pesa payment.","error");
      }else{
        notify(error.message||"Your application could not be completed.","error");
      }
    } finally {
      setLoading(false);
    }
  });

  async function initialiseApplicationAccess() {
    const gate = $("signInGate");
    const { data, error } = await sb.auth.getUser();
    if (error) throw error;
    const user = data && data.user;
    if (!user) {
      form.hidden = true;
      if (gate) gate.hidden = false;
      return;
    }
    if (user.email) {
      $("email").value = user.email;
      $("email").readOnly = true;
    }
    const metadata = user.user_metadata || {};
    if (metadata.full_name && !$("fullName").value) $("fullName").value = metadata.full_name;
  }

  initialiseApplicationAccess().catch(error => {
    console.error("MEI One provider sign-in check:", error);
    form.hidden = true;
    const gate = $("signInGate");
    if (gate) {
      gate.hidden = false;
      const message = gate.querySelector("p");
      if (message) message.textContent = "We could not verify your sign-in. Please sign in to MEI One, then return to this page.";
    }
  });

  loadCatalogue().catch(error=>{
    console.error("MEI provider catalogue:",error);
    catalogue.textContent = "Provider services could not be loaded: " + (error.message||"Please refresh.");
    submitBtn.disabled = true;
  });

  const bio=$("bio"),bioCount=$("bioCount");
  if (bio && bioCount) bio.addEventListener("input",()=>bioCount.textContent=bio.value.length);
})();