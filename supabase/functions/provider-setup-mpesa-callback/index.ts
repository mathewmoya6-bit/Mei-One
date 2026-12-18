import { createClient } from "npm:@supabase/supabase-js@2.45.4";
const URL=Deno.env.get("SUPABASE_URL")??"";
const SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const KEY=Deno.env.get("PROVIDER_SETUP_MPESA_CONSUMER_KEY")??"";
const SECRET=Deno.env.get("PROVIDER_SETUP_MPESA_CONSUMER_SECRET")??"";
const PASSKEY=Deno.env.get("PROVIDER_SETUP_MPESA_PASSKEY")??"";
const SHORTCODE=Deno.env.get("PROVIDER_SETUP_MPESA_SHORTCODE")??"";
const ENV=(Deno.env.get("PROVIDER_SETUP_MPESA_ENVIRONMENT")??"").toLowerCase();
const BASE=ENV==="production"?"https://api.safaricom.co.ke":"https://sandbox.safaricom.co.ke";
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
const clean=(x:unknown)=>typeof x==="string"?x.trim():"";
const isRecord=(x:unknown):x is Record<string,unknown>=>typeof x==="object"&&x!==null&&!Array.isArray(x);
function timestamp(){const p=new Intl.DateTimeFormat("en-GB",{timeZone:"Africa/Nairobi",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const o:Record<string,string>={};for(const x of p)if(x.type!=="literal")o[x.type]=x.value;return o.year+o.month+o.day+o.hour+o.minute+o.second;}
async function getJson(url:string,init:RequestInit){const r=await fetch(url,init);const t=await r.text();let j:Record<string,unknown>;try{j=JSON.parse(t) as Record<string,unknown>}catch{throw new Error("Invalid Safaricom response")};if(!r.ok)throw new Error("Safaricom HTTP "+r.status);return j;}
async function accessToken(){const r=await getJson(BASE+"/oauth/v1/generate?grant_type=client_credentials",{headers:{Authorization:"Basic "+btoa(KEY+":"+SECRET)}});if(!r.access_token)throw new Error("Daraja token unavailable");return r.access_token;}
function metadata(items:unknown,name:string):unknown{const matches=Array.isArray(items)?items.filter((x:unknown)=>isRecord(x)&&x.Name===name):[];return matches.length===1&&isRecord(matches[0])?matches[0].Value:undefined;}
Deno.serve(async req=>{
 if(req.method!=="POST")return json({ResultCode:1,ResultDesc:"Method not allowed"},405);
 try{
  if(!URL||!SERVICE||!KEY||!SECRET||!PASSKEY||SHORTCODE!=="4095377"||!["production","sandbox"].includes(ENV))throw new Error("Callback configuration incomplete");
  const payload=await req.json();
  if(!isRecord(payload)||!isRecord(payload.Body)||!isRecord(payload.Body.stkCallback))return json({ResultCode:1,ResultDesc:"Invalid callback"},400);
  const callback=payload.Body.stkCallback;
  const checkout=clean(callback.CheckoutRequestID),merchant=clean(callback.MerchantRequestID),code=Number(callback.ResultCode);
  if(checkout.length<5||checkout.length>128||!Number.isInteger(code))return json({ResultCode:1,ResultDesc:"Invalid checkout callback"},400);
  const admin=createClient(URL,SERVICE,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:payment,error}=await admin.from("provider_setup_payments").select("id,application_id,user_id,amount,currency,payment_status,checkout_request_id,merchant_request_id").eq("checkout_request_id",checkout).maybeSingle();
  if(error)throw error;if(!payment)throw new Error("Unknown provider setup checkout");
  if(!payment.merchant_request_id||!merchant||merchant!==payment.merchant_request_id)throw new Error("Merchant request ID mismatch");
  if(code!==0){
   // A public Daraja callback is not proof of failure. Confirm the checkout
   // directly with Safaricom before releasing the active attempt for retry.
   const ts=timestamp(),token=await accessToken(),password=btoa(SHORTCODE+PASSKEY+ts);
   const query=await getJson(BASE+"/mpesa/stkpushquery/v1/query",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify({BusinessShortCode:SHORTCODE,Password:password,Timestamp:ts,CheckoutRequestID:checkout})});
   if(clean(query.CheckoutRequestID)!==checkout||String(query.ResponseCode)!=="0")throw new Error("Safaricom STK Query has not confirmed the failed checkout");
   if(query.MerchantRequestID&&clean(query.MerchantRequestID)!==merchant)throw new Error("Safaricom STK Query merchant reference mismatch");
   const verifiedFailure=Number(query.ResultCode);
   if(verifiedFailure===4999){
    const {error:pendingError}=await admin.from("provider_setup_payments").update({payment_status:"processing",result_code:"4999",result_description:clean(query.ResultDesc)||"Safaricom transaction is still processing; awaiting final confirmation.",callback_payload:payload,updated_at:new Date().toISOString()}).eq("id",payment.id).in("payment_status",["pending","processing"]);
    if(pendingError)throw pendingError;
    const {error:appPendingError}=await admin.from("partner_applications").update({provider_setup_payment_status:"pending",updated_at:new Date().toISOString()}).eq("id",payment.application_id).neq("provider_setup_payment_status","paid");
    if(appPendingError)throw appPendingError;
    return json({ResultCode:1,ResultDesc:"Payment is still processing; keep it pending for reconciliation."},503);
   }
   if(!Number.isInteger(verifiedFailure)||verifiedFailure===0)throw new Error("Safaricom STK Query has not confirmed a failed payment");
   let syncApplicationFailure=payment.payment_status==="failed";
   if(["pending","processing"].includes(payment.payment_status)){
    const {data:failedPayment,error:paymentUpdateError}=await admin.from("provider_setup_payments")
     .update({payment_status:"failed",result_code:String(verifiedFailure),result_description:clean(query.ResultDesc)||clean(callback.ResultDesc).slice(0,500),callback_payload:payload,updated_at:new Date().toISOString()})
     .eq("id",payment.id).in("payment_status",["pending","processing"]).select("id").maybeSingle();
    if(paymentUpdateError)throw paymentUpdateError;
    syncApplicationFailure=!!failedPayment;
   }
   if(syncApplicationFailure){
    const {error:applicationUpdateError}=await admin.from("partner_applications")
     .update({provider_setup_payment_status:"failed",updated_at:new Date().toISOString()})
     .eq("id",payment.application_id).neq("provider_setup_payment_status","paid");
    if(applicationUpdateError)throw applicationUpdateError;
   }
   return json({ResultCode:0,ResultDesc:"Acknowledged"});
  }
  const callbackMetadata=isRecord(callback.CallbackMetadata)?callback.CallbackMetadata:{};
  const items=callbackMetadata.Item??[];
  const amount=Number(metadata(items,"Amount"));
  const receipt=clean(metadata(items,"MpesaReceiptNumber")).toUpperCase();
  if(!Number.isInteger(amount)||!receipt||!/^[A-Z0-9]{6,20}$/.test(receipt))throw new Error("Callback amount or receipt is invalid");
  const ts=timestamp(),token=await accessToken(),password=btoa(SHORTCODE+PASSKEY+ts);
  const query=await getJson(BASE+"/mpesa/stkpushquery/v1/query",{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify({BusinessShortCode:SHORTCODE,Password:password,Timestamp:ts,CheckoutRequestID:checkout})});
  if(clean(query.CheckoutRequestID)!==checkout||String(query.ResponseCode)!=="0"||String(query.ResultCode)!=="0")throw new Error("Safaricom STK Query has not confirmed success");
  if(query.MerchantRequestID&&clean(query.MerchantRequestID)!==merchant)throw new Error("Safaricom STK Query merchant reference mismatch");
  const {data:result,error:finalError}=await admin.rpc("finalize_provider_setup_payment",{p_checkout_request_id:checkout,p_receipt:receipt,p_verified_amount:amount,p_merchant_request_id:merchant});
  if(finalError)throw finalError;if(!isRecord(result)||result.success!==true)throw new Error("Atomic provider setup payment finalization failed");
  const {error:payloadError}=await admin.from("provider_setup_payments").update({callback_payload:payload}).eq("id",payment.id);
  if(payloadError)throw payloadError;
  return json({ResultCode:0,ResultDesc:"Acknowledged"});
 }catch(e){console.error("Provider setup callback requires retry/reconciliation",e instanceof Error?e.message:"Unknown");return json({ResultCode:1,ResultDesc:"Payment verification pending"},503);}
});
