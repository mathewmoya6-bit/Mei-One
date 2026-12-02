/* ============================================================
   MEI ONE — PROVIDER REVIEW CONSOLE
   Uses the unified partner_applications -> partners workflow.
   All approval decisions are enforced by Supabase RPCs.
   ============================================================ */
(function(window,document){
  "use strict";
  if(window.MEIProviderReviewLoaded)return;
  window.MEIProviderReviewLoaded=true;

  const admin=window.MEIAdmin||{};
  const previousRender=typeof admin.render==="function"?admin.render:null;
  const sb=()=>window.MEI_SUPABASE||window.supabaseClient||window.MEISupabase||null;
  const $= (tag,cls,text)=>{
    const n=document.createElement(tag);
    if(cls)n.className=cls;
    if(text!==undefined&&text!==null)n.textContent=String(text);
    return n;
  };
  const safe=(v)=>v==null||v===""?"—":String(v);
  const status=(v)=>String(v||"pending").replace(/_/g," ").replace(/\b\w/g,c=>c.toUpperCase());
  function notice(text,error){
    const node=document.getElementById("toast");
    if(node){node.textContent=text;node.dataset.type=error?"error":"info";node.hidden=false;return;}
    window.alert(text);
  }
  async function rpc(name,args){
    const client=sb();
    if(!client)throw new Error("Supabase client unavailable.");
    const {data,error}=await client.rpc(name,args||{});
    if(error)throw error;
    return data;
  }
  function button(label,fn,kind){
    const b=$("button","btn btn-small "+(kind||""),label);
    b.type="button";b.addEventListener("click",async()=>{
      b.disabled=true;
      try{await fn(b);}catch(e){console.error("Provider review:",e);notice(e.message||"Action failed.",true);}
      finally{b.disabled=false;}
    });
    return b;
  }
  function box(body){
    body.replaceChildren();
    const root=$("div");root.style.padding="18px";body.appendChild(root);return root;
  }
  async function viewEvidence(doc){
    const client=sb();
    const {data,error}=await client.storage.from(doc.storage_bucket).createSignedUrl(doc.storage_path,300);
    if(error)throw error;
    window.open(data.signedUrl,"_blank","noopener,noreferrer");
  }
  async function renderProviders(body){
    const root=box(body);
    root.appendChild($("p","meta","Unified provider applications, private evidence review, category approvals and provider account controls."));
    root.appendChild($("p","meta","An approved application creates a provider profile, but every selected category remains pending until its evidence is reviewed and that category is approved."));
    root.appendChild($("div","empty-state","Loading provider applications…"));
    try{
      const client=sb();
      const [appsResult,partnersResult,catsResult,linksResult,paymentsResult]=await Promise.all([
        client.from("partner_applications").select("*").eq("partner_type","service_provider").order("created_at",{ascending:false}).limit(100),
        client.from("partners").select("*").eq("type","service_provider").order("created_at",{ascending:false}).limit(200),
        client.from("partner_application_subservices").select("application_id,subservice_id,service_subservices(id,subservice_code,subservice_name,category_group,requires_verification,required_documents)"),
        client.from("partner_subservices").select("id,partner_id,application_id,subservice_id,status,review_notes,service_subservices(subservice_code,subservice_name,category_group,required_documents)"),
        client.from("provider_setup_payments").select("id,application_id,amount,currency,payment_status,phone_number,account_reference,checkout_request_id,merchant_request_id,mpesa_receipt_number,paid_at,created_at").order("created_at",{ascending:false}).limit(300)
      ]);
      for(const r of [appsResult,partnersResult,catsResult,linksResult,paymentsResult])if(r.error)throw r.error;
      const apps=appsResult.data||[],partners=partnersResult.data||[],cats=catsResult.data||[],links=linksResult.data||[],payments=paymentsResult.data||[];
      const ids=apps.map(a=>a.id);
      let docs=[];
      if(ids.length){
        const dr=await client.from("provider_application_documents").select("*").in("application_id",ids).order("created_at",{ascending:true});
        if(dr.error)throw dr.error;docs=dr.data||[];
      }
      root.replaceChildren();
      const stats=$("div","stat-grid");
      [["Provider applications",apps.length],["Awaiting review",apps.filter(a=>["new","reviewing","docs_requested"].includes(a.status)).length],["Provider profiles",partners.length],["Approved categories",links.filter(x=>x.status==="approved").length]].forEach(([k,v])=>{
        const card=$("article","stat-card");card.append($("div","stat-label",k),$("div","stat-value",v));stats.appendChild(card);
      });
      root.appendChild(stats);

      const appHeading=$("h3","", "Provider applications");
      root.appendChild(appHeading);
      if(!apps.length)root.appendChild($("div","empty-state","No provider applications have been submitted."));
      apps.forEach(app=>{
        const card=$("article","item");
        const top=$("div","item-top");
        top.appendChild($("div","title",app.business_name?app.full_name+" · "+app.business_name:app.full_name));
        const badge=$("span","chip",status(app.status));top.appendChild(badge);card.appendChild(top);
        card.appendChild($("div","meta",[app.email,app.phone,app.location,"Experience: "+safe(app.experience_years)+" years","Submitted: "+new Date(app.created_at).toLocaleString()].join(" · ")));
        if(app.provider_package_code){
          card.appendChild($("div","meta","Setup package: "+app.provider_package_code+" · One-off fee: KES "+Number(app.provider_setup_fee_amount||0).toLocaleString("en-KE")+" · Payment: "+String(app.provider_setup_payment_status||"awaiting_review").replace(/_/g," ")));
        }
        const appPayments=payments.filter(p=>p.application_id===app.id);
        if(appPayments.length){
          const paymentHeading=$("h4","","Setup payment history ("+appPayments.length+")");card.appendChild(paymentHeading);
          appPayments.forEach(payment=>{
            const paymentRow=$("div","meta",[
              "KES "+Number(payment.amount).toLocaleString("en-KE"),
              status(payment.payment_status),
              payment.mpesa_receipt_number?"Receipt "+payment.mpesa_receipt_number:null,
              payment.account_reference?"Reference "+payment.account_reference:null,
              payment.phone_number||null,
              payment.paid_at?"Paid "+new Date(payment.paid_at).toLocaleString():null
            ].filter(Boolean).join(" · "));
            card.appendChild(paymentRow);
          });
        }
        if(app.details)card.appendChild($("p","meta",app.details));
        const appCats=cats.filter(x=>x.application_id===app.id);
        const categoryList=$("div","meta");
        categoryList.appendChild($("strong","","Selected categories: "));
        categoryList.appendChild(document.createTextNode(appCats.map(x=>x.service_subservices&&x.service_subservices.subservice_name).filter(Boolean).join(", ")||"No categories linked"));
        card.appendChild(categoryList);

        const appDocs=docs.filter(d=>d.application_id===app.id);
        const docHeading=$("h4","","Verification documents ("+appDocs.length+")");card.appendChild(docHeading);
        if(!appDocs.length)card.appendChild($("p","meta","No documents uploaded."));
        appDocs.forEach(doc=>{
          const row=$("div","actions");
          row.appendChild($("span","meta",(doc.document_type||"document").replace(/_/g," ")+" · "+status(doc.review_status)+" · "+doc.original_filename));
          row.appendChild(button("View",()=>viewEvidence(doc),"btn-outline"));
          if(doc.review_status==="pending"){
            row.appendChild(button("Approve document",async()=>{
              await rpc("admin_review_provider_document",{p_document_id:doc.id,p_decision:"approved",p_review_notes:null});
              notice("Document approved.");await renderProviders(body);
            }));
            row.appendChild(button("Reject document",async()=>{
              const note=window.prompt("Reason for rejecting this document:","");if(note===null)return;
              await rpc("admin_review_provider_document",{p_document_id:doc.id,p_decision:"rejected",p_review_notes:note});
              notice("Document rejected.");await renderProviders(body);
            },"btn-danger"));
          }
          card.appendChild(row);
        });

        const actions=$("div","actions");
        if(app.status==="awaiting_setup_payment" && app.provider_setup_payment_status==="paid"){
          actions.appendChild(button("Finalise provider approval",async()=>{
            if(!window.confirm("Confirm final provider profile approval? Service categories will still require separate document verification and category approval."))return;
            await rpc("admin_review_provider_application",{p_application_id:app.id,p_decision:"approved",p_review_notes:"Setup payment verified; provider profile approved. Category approvals remain separate."});
            notice("Provider profile approved after verified setup payment. Review each category separately.");await renderProviders(body);
          }));
        }
        if(["new","reviewing","docs_requested","awaiting_setup_payment"].includes(app.status)){
        }
        if(["new","reviewing","docs_requested"].includes(app.status)){
          actions.appendChild(button("Preliminary approval & request setup fee",async()=>{
            const pkg=String(app.provider_package_code||"").toUpperCase();
            const amount=Number(app.provider_setup_fee_amount);
            if(!["BASIC","PROFESSIONAL","BUSINESS"].includes(pkg)||!Number.isFinite(amount)||amount<=0){
              notice("This application has no valid package/fee snapshot. Ask the applicant to resubmit after the package setup is corrected.","error");return;
            }
            if(!window.confirm("Preliminarily accept this application and request the one-off "+pkg+" setup fee of KES "+amount.toLocaleString("en-KE")+"? This does not activate the provider."))return;
            await rpc("admin_preapprove_provider_application",{p_application_id:app.id,p_review_notes:"Preliminarily accepted; setup payment required before final approval."});
            notice("Preliminary approval recorded. Applicant must complete setup payment before final approval.");await renderProviders(body);
          }));
          actions.appendChild(button("Mark reviewing",async()=>{
            await rpc("admin_review_provider_application",{p_application_id:app.id,p_decision:"reviewing",p_review_notes:"Under administrator review"});
            notice("Application marked as reviewing.");await renderProviders(body);
          },"btn-outline"));
          actions.appendChild(button("Request documents",async()=>{
            const note=window.prompt("Tell the applicant what additional evidence is required:","");if(note===null)return;
            await rpc("admin_review_provider_application",{p_application_id:app.id,p_decision:"docs_requested",p_review_notes:note});
            notice("Additional documents requested.");await renderProviders(body);
          },"btn-outline"));
          actions.appendChild(button("Reject application",async()=>{
            const note=window.prompt("Reason for rejection:","");if(note===null)return;
            await rpc("admin_review_provider_application",{p_application_id:app.id,p_decision:"rejected",p_review_notes:note});
            notice("Application rejected.");await renderProviders(body);
          },"btn-danger"));
        }
        card.appendChild(actions);
        root.appendChild(card);
      });

      root.appendChild($("h3","","Provider service-category approvals"));
      if(!links.length)root.appendChild($("div","empty-state","No provider category assignments are awaiting review."));
      links.forEach(link=>{
        const partner=partners.find(p=>p.id===link.partner_id);
        const detail=link.service_subservices||{};
        const card=$("article","item");
        card.appendChild($("div","item-top"));
        card.lastChild.append($("div","title",(partner&&(partner.business_name||partner.full_name)||"Provider")+" · "+safe(detail.subservice_name)),$("span","chip",status(link.status)));
        card.appendChild($("div","meta",safe(detail.category_group)+" · "+safe(partner&&partner.location)));
        const evidence=docs.filter(d=>d.application_id===link.application_id&&d.subservice_id===link.subservice_id);
        card.appendChild($("p","meta","Evidence: "+evidence.map(d=>(d.document_type||"").replace(/_/g," ")+" ("+status(d.review_status)+")").join(", ")));
        const actions=$("div","actions");
        if(link.status!=="approved"){
          actions.appendChild(button("Approve category",async()=>{
            await rpc("admin_review_provider_subservice",{p_partner_subservice_id:link.id,p_decision:"approved",p_review_notes:null});
            notice("Provider category approved.");await renderProviders(body);
          }));
        }
        if(link.status!=="rejected"){
          actions.appendChild(button("Reject category",async()=>{
            const note=window.prompt("Reason for rejecting this category:","");if(note===null)return;
            await rpc("admin_review_provider_subservice",{p_partner_subservice_id:link.id,p_decision:"rejected",p_review_notes:note});
            notice("Provider category rejected.");await renderProviders(body);
          },"btn-danger"));
        }
        if(link.status!=="suspended"){
          actions.appendChild(button("Suspend category",async()=>{
            const note=window.prompt("Reason for suspension:","");if(note===null)return;
            await rpc("admin_review_provider_subservice",{p_partner_subservice_id:link.id,p_decision:"suspended",p_review_notes:note});
            notice("Provider category suspended.");await renderProviders(body);
          },"btn-outline"));
        }
        card.appendChild(actions);root.appendChild(card);
      });

      root.appendChild($("h3","","Provider account controls"));
      if(!partners.length)root.appendChild($("div","empty-state","No approved provider profiles yet."));
      partners.forEach(partner=>{
        const card=$("article","item");
        card.appendChild($("div","item-top"));
        card.lastChild.append($("div","title",partner.business_name||partner.full_name||"Provider"),$("span","chip",status(partner.status)));
        card.appendChild($("div","meta",[partner.email,partner.phone,partner.location].filter(Boolean).join(" · ")));
        const actions=$("div","actions");
        if(partner.status==="approved"){
          actions.appendChild(button("Suspend provider",async()=>{
            const reason=window.prompt("Reason for suspension:","");if(reason===null)return;
            await rpc("admin_set_partner_status",{p_partner:partner.id,p_status:"suspended",p_reason:reason});
            notice("Provider suspended.");await renderProviders(body);
          },"btn-danger"));
        }else{
          actions.appendChild(button("Reinstate provider",async()=>{
            if(!window.confirm("Reinstate this provider profile? Category approvals remain unchanged."))return;
            await rpc("admin_set_partner_status",{p_partner:partner.id,p_status:"approved",p_reason:null});
            notice("Provider reinstated.");await renderProviders(body);
          }));
        }
        card.appendChild(actions);root.appendChild(card);
      });
    }catch(error){
      console.error("MEI provider review console:",error);
      root.replaceChildren($("div","empty-state","Could not load provider review data: "+(error.message||"Unknown error")));
    }
  }

  admin.render=function(name,body,titleEl){
    if(name==="providers"){
      if(titleEl)titleEl.textContent="Provider applications & approvals";
      renderProviders(body);
      return true;
    }
    if(previousRender)return previousRender.apply(this,arguments);
    return false;
  };
  window.MEIAdmin=admin;
})(window,document);