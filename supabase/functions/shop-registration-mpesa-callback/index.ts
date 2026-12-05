import { createClient } from "npm:@supabase/supabase-js@2.45.4";
const URL=Deno.env.get("SUPABASE_URL")??"",SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const KEY=Deno.env.get("MPESA_CONSUMER_KEY")??"",SECRET=Deno.env.get("MPESA_CONSUMER_SECRET")??"",PASSKEY=Deno.env.get("MPESA_PASSKEY")??"";
const SHORTCODE=Deno.env.get("MPESA_SHORTCODE")??"4095377",ENV=(Deno.env.get("MPESA_ENV")??"sandbox").toLowerCase();
const BASE=ENV==="production"?"https://api.safaricom.co.ke":"https://sandbox.safaricom.co.ke";
const json=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
const clean=(v:unknown)=>typeof v==="string"?v.trim():"";
const isRecord=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
function phone(v:unknown){let x=String(v??"").replace(/\D/g,"");if(x.startsWith("0"))x="254"+x.slice(1);else if(x.startsWith("7")||x.startsWith("1"))x="254"+x;return /^254[17]\d{8}$/.test(x)?x:null;}
function stamp(){const p=new Intl.DateTimeFormat("en-GB",{timeZone:"Africa/Nairobi",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const o:Record<string,string>={};for(const x of p)if(x.type!=="literal")o[x.type]=x.value;return o.year+o.month+o.day+o.hour+o.minute+o.second;}
async function getJson(url:string,init:RequestInit){const r=await fetch(url,init);const t=await r.text();let j:Record<string,unknown>;try{j=JSON.parse(t)}catch{throw new Error("Invalid Safaricom response")};if(!r.ok)throw new Error("Safaricom HTTP "+r.status);return j;}
async function token(){const r=await getJson(BASE+"/oauth/v1/generate?grant_type=client_credentials",{headers:{Authorization:"Basic "+btoa(KEY+":"+SECRET)}});if(!r.access_token)throw new Error("Daraja token unavailable");return String(r.access_token);}
function metadata(items:unknown,name:string){if(!Array.isArray(items))return undefined;const found=items.filter(x=>isRecord(x)&&String(x.Name??"").toLowerCase()===name.toLowerCase());return found.length===1&&isRecord(found[0])?found[0].Value:undefined;}
Deno.serve(async req=>{
 if(req.method!=="POST")return json({ResultCode:1,ResultDesc:"Method not allowed"},405);
 try{
  if(!URL||!SERVICE||!KEY||!SECRET||!PASSKEY||SHORTCODE!=="4095377"||!["production","sandbox"].includes(ENV))throw new Error("Shop callback configuration incomplete");
  const payload=await req.json();if(!isRecord(payload)||!isRecord(payload.Body)||!isRecord(payload.Body.stkCallback))return json({ResultCode:1,ResultDesc:"Invalid callback"},400);
  const c=payload.Body.stkCallback,checkout=clean(c.CheckoutRequestID),merchant=clean(c.MerchantRequestID),code=Number(c.ResultCode);
  if(checkout.length<5||checkout.length>128||!Number.isInteger(code))return json({ResultCode:1,ResultDesc:"Invalid checkout callback"},400);
  const admin=createClient(URL,SERVICE,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:p,error}=await admin.from("marketplace_shop_setup_payments").select("id,shop_id,owner_user_id,amount,currency,phone_number,payment_status,checkout_request_id,merchant_request_id").eq("checkout_request_id",checkout).maybeSingle();
  if(error)throw error;
  if(!p){
   const {error:inboxError}=await admin.from("marketplace_shop_mpesa_callback_inbox").upsert({checkout_request_id:checkout,payload,received_at:new Date().toISOString(),last_error:"Waiting for STK request reference to be linked"},{onConflict:"checkout_request_id"});
   if(inboxError)throw inboxError;
   return json({ResultCode:0,ResultDesc:"Callback safely queued"});
  }
  if(!p.merchant_request_id||merchant!==p.merchant_request_id)throw new Error("Merchant request ID mismatch");
  const ts=stamp(),access=await token(),password=btoa(SHORTCODE+PASSKEY+ts);
  const q=await getJson(BASE+"/mpesa/stkpushquery/v1/query",{method:"POST",headers:{Authorization:"Bearer "+access,"Content-Type":"application/json"},body:JSON.stringify({BusinessShortCode:SHORTCODE,Password:password,Timestamp:ts,CheckoutRequestID:checkout})});
  if(clean(q.CheckoutRequestID)!==checkout||String(q.ResponseCode)!=="0"||(q.MerchantRequestID&&clean(q.MerchantRequestID)!==merchant))throw new Error("Safaricom STK Query has not confirmed this checkout");
  const verifiedCode=Number(q.ResultCode);if(!Number.isInteger(verifiedCode))throw new Error("Safaricom has not returned a final payment result");
  if(verifiedCode!==0){
   if(["pending","processing"].includes(p.payment_status)){
    const {data:failed,error:failErr}=await admin.from("marketplace_shop_setup_payments").update({payment_status:"failed",result_code:String(verifiedCode),result_description:clean(q.ResultDesc)||clean(c.ResultDesc),callback_payload:payload,updated_at:new Date().toISOString()}).eq("id",p.id).in("payment_status",["pending","processing"]).select("id").maybeSingle();
    if(failErr)throw failErr;
    if(failed){const {error:shopErr}=await admin.from("marketplace_shops").update({status:"pending",updated_at:new Date().toISOString()}).eq("id",p.shop_id).eq("status","awaiting_payment");if(shopErr)throw shopErr;}
   }
   await admin.from("marketplace_shop_mpesa_callback_inbox").update({processed_at:new Date().toISOString(),processing_attempts:1,last_error:null}).eq("checkout_request_id",checkout);
   return json({ResultCode:0,ResultDesc:"Acknowledged"});
  }
  const items=isRecord(c.CallbackMetadata)?c.CallbackMetadata.Item:undefined;
  const amount=Number(metadata(items,"Amount")),receipt=clean(metadata(items,"MpesaReceiptNumber")).toUpperCase(),payer=phone(metadata(items,"PhoneNumber"));
  if(!Number.isInteger(amount)||amount!==Number(p.amount)||p.currency!=="KES"||!receipt||!/^[A-Z0-9]{6,20}$/.test(receipt))throw new Error("Callback amount, currency or receipt does not match payment");
  if(!payer||payer!==phone(p.phone_number))throw new Error("Callback payer does not match the shop owner's registered phone");
  const {data:finalized,error:finalError}=await admin.rpc("finalize_marketplace_shop_setup_payment",{p_checkout_request_id:checkout,p_receipt:receipt,p_verified_amount:amount,p_merchant_request_id:merchant});
  if(finalError)throw finalError;if(!isRecord(finalized)||finalized.success!==true)throw new Error("Atomic shop payment finalization failed");
  const {error:payloadErr}=await admin.from("marketplace_shop_setup_payments").update({callback_payload:payload}).eq("id",p.id);if(payloadErr)throw payloadErr;
  await admin.from("marketplace_shop_mpesa_callback_inbox").update({processed_at:new Date().toISOString(),processing_attempts:1,last_error:null}).eq("checkout_request_id",checkout);
  return json({ResultCode:0,ResultDesc:"Acknowledged"});
 }catch(e){console.error("Shop setup callback requires reconciliation",e instanceof Error?e.message:"unknown");return json({ResultCode:1,ResultDesc:"Payment verification pending"},503);}
});