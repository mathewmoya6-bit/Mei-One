import { createClient } from "npm:@supabase/supabase-js@2";

const URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CONSUMER_KEY = Deno.env.get("MPESA_CONSUMER_KEY") ?? "";
const CONSUMER_SECRET = Deno.env.get("MPESA_CONSUMER_SECRET") ?? "";
const ENV = (Deno.env.get("MPESA_ENVIRONMENT") ?? Deno.env.get("MPESA_ENV") ?? "production").toLowerCase();
const BASE = ENV === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
const CALLBACK_TOKEN = Deno.env.get("MPESA_B2C_CALLBACK_TOKEN") ?? "";
const RESULT_URL = URL.replace(/\/+$/, "") + "/functions/v1/marketplace-b2c-refund-result?token=" + encodeURIComponent(CALLBACK_TOKEN);
const TIMEOUT_URL = URL.replace(/\/+$/, "") + "/functions/v1/marketplace-b2c-refund-timeout?token=" + encodeURIComponent(CALLBACK_TOKEN);
const ALLOWED = new Set(["https://mei-one.com", "https://www.mei-one.com"]);

function reply(body: unknown, status = 200, origin = "") {
  const headers = new Headers({"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
  if (origin && ALLOWED.has(origin)) { headers.set("Access-Control-Allow-Origin", origin); headers.set("Vary","Origin"); }
  return new Response(JSON.stringify(body), {status,headers});
}
function normalizePhone(value: unknown): string {
  let p=String(value??"").replace(/[^0-9]/g,"");
  if(p.startsWith("0")) p="254"+p.slice(1);
  else if(p.startsWith("7")||p.startsWith("1")) p="254"+p;
  return /^254[17]\d{8}$/.test(p)?p:"";
}
function uuid(value: unknown): value is string { return typeof value==="string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
async function token() {
  if(!CONSUMER_KEY||!CONSUMER_SECRET) throw new Error("Daraja OAuth credentials are not configured");
  const r=await fetch(BASE+"/oauth/v1/generate?grant_type=client_credentials",{headers:{Authorization:"Basic "+btoa(CONSUMER_KEY+":"+CONSUMER_SECRET),Accept:"application/json"},signal:AbortSignal.timeout(15000)});
  const b=await r.json().catch(()=>({}));
  if(!r.ok||!b.access_token) throw new Error("Daraja authentication failed");
  return String(b.access_token);
}

Deno.serve(async(req:Request)=>{
  const origin=req.headers.get("origin")??"";
  if(req.method==="OPTIONS") return reply({},204,origin);
  if(origin&&!ALLOWED.has(origin)) return reply({success:false,error:"Origin not allowed"},403);
  if(req.method!=="POST") return reply({success:false,error:"Method not allowed"},405,origin);
  if(!URL||!SERVICE_KEY) return reply({success:false,error:"Refund service unavailable"},503,origin);
  const auth=(req.headers.get("authorization")??"").match(/^Bearer\s+(.+)$/i)?.[1]?.trim()??"";
  if(!auth) return reply({success:false,error:"Authentication required"},401,origin);
  const admin=createClient(URL,SERVICE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:who,error:whoError}=await admin.auth.getUser(auth);
  if(whoError||!who.user) return reply({success:false,error:"Invalid session"},401,origin);
  const {data:adminRow,error:adminError}=await admin.from("admin_users").select("role,is_active").eq("user_id",who.user.id).eq("is_active",true).maybeSingle();
  if(adminError||!adminRow||!["ADMIN","SUPER_ADMIN"].includes(String(adminRow.role).toUpperCase())) return reply({success:false,error:"Administrator access required"},403,origin);

  let body:Record<string,unknown>;
  try { const raw=await req.text(); if(raw.length>12000) return reply({success:false,error:"Request too large"},413,origin); const parsed=JSON.parse(raw); if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)) throw new Error(); body=parsed; }
  catch { return reply({success:false,error:"Invalid JSON request"},400,origin); }

  const action=String(body.action??"request");
  if(action==="request") {
    const orderId=body.order_id;
    const reason=String(body.reason??"").trim();
    if(!uuid(orderId)||reason.length<2||reason.length>500) return reply({success:false,error:"A valid order ID and refund reason are required"},400,origin);
    const {data:order,error:orderError}=await admin.from("marketplace_orders").select("id,order_number,customer_user_id,total_amount,currency,payment_status,order_status").eq("id",orderId).maybeSingle();
    if(orderError||!order) return reply({success:false,error:"Order not found"},404,origin);
    if(order.payment_status!=="paid"||String(order.currency).toUpperCase()!=="KES") return reply({success:false,error:"Only paid KES orders can be refunded"},409,origin);
    const {data:dispatch,error:dispatchError}=await admin.from("marketplace_supplier_order_dispatches").select("id,dispatch_status").eq("order_id",orderId).eq("dispatch_status","rejected").limit(1).maybeSingle();
    if(dispatchError||!dispatch) return reply({success:false,error:"Refund is permitted only after supplier rejection is recorded"},409,origin);
    const {data:payments,error:paymentError}=await admin.from("payments").select("id,user_id,amount,currency,payment_method,payment_status,mpesa_phone").eq("marketplace_order_id",orderId).eq("payment_method","mpesa").eq("payment_status","paid").order("created_at",{ascending:false}).limit(1);
    const payment=payments?.[0];
    if(paymentError||!payment) return reply({success:false,error:"No matching paid M-Pesa transaction was found"},409,origin);
    const amount=Number(payment.amount), orderAmount=Number(order.total_amount), phone=normalizePhone(payment.mpesa_phone);
    if(!Number.isSafeInteger(amount)||amount<=0||amount!==orderAmount||String(payment.currency).toUpperCase()!=="KES"||!phone) return reply({success:false,error:"Payment amount or original M-Pesa recipient requires manual review"},409,origin);
    const idempotency=uuid(body.idempotency_key)?body.idempotency_key:crypto.randomUUID();
    const row={payment_id:payment.id,order_id:order.id,customer_user_id:order.customer_user_id,requested_by:who.user.id,amount,currency:"KES",recipient_phone:phone,reason,idempotency_key:idempotency,originator_conversation_id:crypto.randomUUID(),status:"pending"};
    const {data:created,error:createError}=await admin.from("marketplace_b2c_refunds").insert(row).select("id,order_id,payment_id,amount,currency,recipient_phone,status,originator_conversation_id,created_at").maybeSingle();
    if(createError) {
      if(createError.code==="23505") {
        const {data:existing}=await admin.from("marketplace_b2c_refunds").select("id,order_id,payment_id,amount,currency,recipient_phone,status,originator_conversation_id,created_at").eq("payment_id",payment.id).maybeSingle();
        if(existing) return reply({success:true,idempotent:true,refund:existing,live_refunds_enabled:false},200,origin);
      }
      console.error("Refund request insert failed",createError.message);
      return reply({success:false,error:"Unable to record refund request"},500,origin);
    }
    return reply({success:true,refund:created,live_refunds_enabled:false,message:"Refund request recorded. Live B2C disbursement remains disabled."},201,origin);
  }

  if(action==="initiate") {
    const refundId=body.refund_id;
    if(!uuid(refundId)) return reply({success:false,error:"Valid refund ID required"},400,origin);
    if(Deno.env.get("MPESA_B2C_ENABLED")!=="true"||Deno.env.get("MPESA_B2C_ACCOUNT_CONFIRMED")!=="true") return reply({success:false,error:"Live B2C refunds are disabled pending Safaricom production approval and credential verification"},423,origin);
    if(ENV!=="production") return reply({success:false,error:"B2C refund service is not configured for production"},503,origin);
    const initiator=Deno.env.get("MPESA_B2C_INITIATOR_NAME")??"";
    const credential=Deno.env.get("MPESA_B2C_SECURITY_CREDENTIAL")??"";
    const shortcode=Deno.env.get("MPESA_B2C_SHORTCODE")??"";
    const command=Deno.env.get("MPESA_B2C_COMMAND_ID")??"BusinessPayment";
    if(!initiator||!credential||CALLBACK_TOKEN.length<32||!/^\d{5,7}$/.test(shortcode)||!["BusinessPayment","SalaryPayment","PromotionPayment"].includes(command)) return reply({success:false,error:"B2C production secrets are incomplete"},503,origin);
    const {data:refund,error:refundError}=await admin.from("marketplace_b2c_refunds").select("*").eq("id",refundId).maybeSingle();
    if(refundError||!refund) return reply({success:false,error:"Refund request not found"},404,origin);
    if(refund.status!=="pending") return reply({success:false,error:"Refund is not pending; do not resubmit an existing B2C request",status:refund.status},409,origin);
    if(!Number.isSafeInteger(Number(refund.amount))) return reply({success:false,error:"B2C only supports whole-shilling amounts; manual review required"},409,origin);
    let accessToken:string;
    try { accessToken=await token(); } catch(e) { return reply({success:false,error:"Daraja authentication failed; no refund request was submitted"},503,origin); }
    const {data:locked,error:lockError}=await admin.from("marketplace_b2c_refunds").update({status:"submitting",request_payload:{command_id:command,shortcode,recipient:refund.recipient_phone,amount:refund.amount,result_url:RESULT_URL.split("?")[0],timeout_url:TIMEOUT_URL.split("?")[0]},updated_at:new Date().toISOString()}).eq("id",refundId).eq("status","pending").select("id,originator_conversation_id,amount,recipient_phone,order_id").maybeSingle();
    if(lockError||!locked) return reply({success:false,error:"Refund is no longer pending; check its status before retrying"},409,origin);
    let response:Response;
    let data:Record<string,unknown>;
    try {
      response=await fetch(BASE+"/mpesa/b2c/v3/paymentrequest",{method:"POST",headers:{Authorization:"Bearer "+accessToken,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({OriginatorConversationID:locked.originator_conversation_id,InitiatorName:initiator,SecurityCredential:credential,CommandID:command,Amount:Number(locked.amount),PartyA:shortcode,PartyB:locked.recipient_phone,Remarks:("MEI One refund "+locked.order_id).slice(0,100),QueueTimeOutURL:TIMEOUT_URL,ResultURL:RESULT_URL,Occassion:"Marketplace refund"}),signal:AbortSignal.timeout(25000)});
      data=await response.json().catch(()=>({}));
    } catch {
      await admin.from("marketplace_b2c_refunds").update({status:"timeout_unknown",last_error:"Network timeout after B2C submission attempt; reconcile before any retry",updated_at:new Date().toISOString()}).eq("id",refundId).eq("status","submitting");
      return reply({success:false,status:"timeout_unknown",error:"Safaricom submission outcome is unknown. Do not retry; wait for callback or reconcile with Safaricom."},202,origin);
    }
    if(!response.ok||String(data.ResponseCode??"")!=="0") {
      const status=response.status>=500?"timeout_unknown":"failed";
      await admin.from("marketplace_b2c_refunds").update({status,response_payload:data,last_error:"Daraja did not acknowledge B2C request ("+response.status+")",updated_at:new Date().toISOString(),...(status==="failed"?{completed_at:new Date().toISOString()}:{})}).eq("id",refundId).eq("status","submitting");
      return reply({success:false,status,error:status==="failed"?"Safaricom rejected the B2C request":"Safaricom response was inconclusive; reconcile before retrying"},status==="failed"?502:202,origin);
    }
    const {data:updated,error:updateError}=await admin.from("marketplace_b2c_refunds").update({status:"submitted",conversation_id:String(data.ConversationID??""),response_payload:data,submitted_at:new Date().toISOString(),updated_at:new Date().toISOString(),last_error:null}).eq("id",refundId).eq("status","submitting").select("id,status,amount,recipient_phone,originator_conversation_id,conversation_id,submitted_at").maybeSingle();
    if(updateError||!updated) return reply({success:false,status:"manual_review",error:"Safaricom acknowledged the request but the local record needs reconciliation. Do not retry."},202,origin);
    return reply({success:true,refund:updated,message:"Safaricom accepted the B2C request; final completion is pending ResultURL."},202,origin);
  }
  return reply({success:false,error:"Unsupported action"},400,origin);
});
