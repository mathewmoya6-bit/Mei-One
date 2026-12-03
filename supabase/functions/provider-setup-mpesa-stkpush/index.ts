import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const URL=Deno.env.get("SUPABASE_URL")??"";
const ANON=Deno.env.get("SUPABASE_ANON_KEY")??"";
const SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const KEY=Deno.env.get("PROVIDER_SETUP_MPESA_CONSUMER_KEY")??"";
const SECRET=Deno.env.get("PROVIDER_SETUP_MPESA_CONSUMER_SECRET")??"";
const PASSKEY=Deno.env.get("PROVIDER_SETUP_MPESA_PASSKEY")??"";
const SHORTCODE=Deno.env.get("PROVIDER_SETUP_MPESA_SHORTCODE")??"";
const TX_TYPE=Deno.env.get("PROVIDER_SETUP_MPESA_TRANSACTION_TYPE")??"CustomerPayBillOnline";
const ENV=(Deno.env.get("PROVIDER_SETUP_MPESA_ENVIRONMENT")??"").toLowerCase();
const CALLBACK=Deno.env.get("PROVIDER_SETUP_MPESA_CALLBACK_URL")??"";
const BASE=ENV==="production"?"https://api.safaricom.co.ke":"https://sandbox.safaricom.co.ke";
const ORIGINS=(Deno.env.get("ALLOWED_ORIGINS")??"https://mei-one.com").split(",").map(x=>x.trim());
const cors=(origin:string)=>({"Access-Control-Allow-Origin":ORIGINS.includes(origin)?origin:"https://mei-one.com","Access-Control-Allow-Headers":"authorization,apikey,content-type","Access-Control-Allow-Methods":"POST,OPTIONS","Vary":"Origin"});
const json=(body:unknown,status=200,origin="")=>new Response(JSON.stringify(body),{status,headers:{...cors(origin),"Content-Type":"application/json","Cache-Control":"no-store"}});
const clean=(x:unknown)=>typeof x==="string"?x.trim():"";
function phone(raw:unknown){let s=clean(raw).replace(/[\s()+-]/g,"");if(s.startsWith("0"))s="254"+s.slice(1);else if(s.startsWith("7")||s.startsWith("1"))s="254"+s;return /^254[17]\d{8}$/.test(s)?s:null;}
function timestamp(){const p=new Intl.DateTimeFormat("en-GB",{timeZone:"Africa/Nairobi",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const o:Record<string,string>={};for(const x of p)if(x.type!=="literal")o[x.type]=x.value;return o.year+o.month+o.day+o.hour+o.minute+o.second;}
async function jsonFetch(url:string,init:RequestInit){const r=await fetch(url,init);const t=await r.text();let j:Record<string,unknown>;try{j=JSON.parse(t) as Record<string,unknown>}catch{throw new Error("Safaricom returned invalid JSON")};if(!r.ok)throw new Error("Safaricom HTTP "+r.status);return j;}
async function token(){const r=await jsonFetch(BASE+"/oauth/v1/generate?grant_type=client_credentials",{headers:{Authorization:"Basic "+btoa(KEY+":"+SECRET),Accept:"application/json"}});if(!r.access_token)throw new Error("Daraja access token missing");return r.access_token;}
Deno.serve(async req=>{
 let adminClient:ReturnType<typeof createClient>|null=null;
 let setupPaymentId:string|null=null;
 let applicationId:string|null=null;
 let stkRequestStarted=false;
 const origin=req.headers.get("origin")??"";
 if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors(origin)});
 if(req.method!=="POST")return json({error:"Method not allowed"},405,origin);
 if(origin&&!ORIGINS.includes(origin))return json({error:"Origin not allowed"},403,origin);
 if(!URL||!ANON||!SERVICE||!KEY||!SECRET||!PASSKEY||SHORTCODE!=="4095377"||TX_TYPE!=="CustomerPayBillOnline"||!["production","sandbox"].includes(ENV)||CALLBACK!==URL.replace(/\/+$/,"")+"/functions/v1/provider-setup-mpesa-callback")return json({error:"Provider setup payment service is not correctly configured"},503,origin);
 try{
  const auth=req.headers.get("authorization")??"";if(!auth.toLowerCase().startsWith("bearer "))return json({error:"Sign in required"},401,origin);
  const anon=createClient(URL,ANON,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:userData,error:userError}=await anon.auth.getUser(auth.slice(7).trim());if(userError||!userData.user)return json({error:"Invalid session"},401,origin);
  const body=await req.json();const appId=clean(body.application_id);applicationId=appId;const msisdn=phone(body.phone_number);
  if(!/^[0-9a-f-]{36}$/i.test(appId)||!msisdn)return json({error:"Valid application and Kenyan phone number are required"},400,origin);
  const admin=createClient(URL,SERVICE,{auth:{persistSession:false,autoRefreshToken:false}});
  adminClient=admin;
  const {data:app,error:appErr}=await admin.from("partner_applications").select("id,user_id,status,provider_package_code,provider_setup_fee_amount,provider_setup_fee_currency,provider_setup_payment_status").eq("id",appId).eq("user_id",userData.user.id).maybeSingle();
  if(appErr)throw appErr;if(!app)return json({error:"Provider application not found"},404,origin);
  if(app.status!=="awaiting_setup_payment"||!["awaiting_payment","failed"].includes(app.provider_setup_payment_status))return json({error:"Application is not awaiting setup payment"},409,origin);
  const amount=Number(app.provider_setup_fee_amount);
  if(app.provider_setup_fee_currency!=="KES"||!Number.isInteger(amount)||amount<=0)return json({error:"Invalid server-side setup fee"},409,origin);
  const {data:active,error:activeErr}=await admin.from("provider_setup_payments").select("id,payment_status,created_at").eq("application_id",app.id).in("payment_status",["pending","processing"]).order("created_at",{ascending:false}).limit(1);
  if(activeErr)throw activeErr;if(active?.length)return json({error:"A payment request is already active. Check your phone or contact support before retrying."},409,origin);
  const reference="PSET"+crypto.randomUUID().replace(/-/g,"").slice(0,12).toUpperCase();
  const {data:payment,error:insertErr}=await admin.from("provider_setup_payments").insert({application_id:app.id,user_id:userData.user.id,package_code:app.provider_package_code,amount,currency:"KES",payment_status:"pending",phone_number:msisdn,account_reference:reference,initiated_at:new Date().toISOString()}).select("id").single();
  if(insertErr)throw insertErr;
  setupPaymentId=payment.id;
  const ts=timestamp(),access=await token(),password=btoa(SHORTCODE+PASSKEY+ts);
  stkRequestStarted=true;
  const result=await jsonFetch(BASE+"/mpesa/stkpush/v1/processrequest",{method:"POST",headers:{Authorization:"Bearer "+access,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify({BusinessShortCode:SHORTCODE,Password:password,Timestamp:ts,TransactionType:"CustomerPayBillOnline",Amount:amount,PartyA:msisdn,PartyB:SHORTCODE,PhoneNumber:msisdn,CallBackURL:CALLBACK,AccountReference:reference,TransactionDesc:"MEI One provider setup "+app.provider_package_code})});
  const checkout=clean(result.CheckoutRequestID),merchant=clean(result.MerchantRequestID);
  if(String(result.ResponseCode)!=="0"||!checkout||!merchant){
   const {error:paymentFailError}=await admin.from("provider_setup_payments")
    .update({payment_status:"failed",result_code:clean(result.ResponseCode),result_description:clean(result.ResponseDescription),updated_at:new Date().toISOString()})
    .eq("id",payment.id).eq("payment_status","pending");
   if(paymentFailError){console.error("Could not close rejected STK attempt",payment.id,paymentFailError.message);return json({error:"Safaricom rejected the STK request but the payment record needs reconciliation. Do not retry yet; contact support."},503,origin);}
   const {error:appFailError}=await admin.from("partner_applications")
    .update({provider_setup_payment_status:"failed",updated_at:new Date().toISOString()})
    .eq("id",app.id);
   if(appFailError){console.error("Could not sync rejected STK status",app.id,appFailError.message);return json({error:"Safaricom rejected the STK request. Payment status is being reconciled; refresh this page before retrying."},503,origin);}
   return json({error:"Safaricom did not accept the STK request. You may safely retry."},502,origin);
  }
  const {error:updateErr}=await admin.from("provider_setup_payments").update({payment_status:"processing",checkout_request_id:checkout,merchant_request_id:merchant,updated_at:new Date().toISOString()}).eq("id",payment.id);
  if(updateErr){console.error("STK accepted but checkout reference could not be saved",payment.id,checkout);return json({error:"STK was sent but the payment record needs reconciliation. Do not initiate another payment; contact support with reference "+reference},503,origin);}
  const {error:appStatusErr}=await admin.from("partner_applications").update({provider_setup_payment_status:"pending",updated_at:new Date().toISOString()}).eq("id",app.id).eq("user_id",userData.user.id);
  if(appStatusErr){console.error("STK accepted but application payment status update failed",payment.id,app.id);return json({error:"M-Pesa prompt was sent. Payment status is being reconciled; do not start another payment."},503,origin);}
  return json({success:true,message:"M-Pesa prompt sent. Enter your PIN, then return to this page to refresh payment status.",payment_id:payment.id,amount,currency:"KES",account_reference:reference,checkout_request_id:checkout,shortcode:SHORTCODE,transaction_type:TX_TYPE},200,origin);
 }catch(e){
  console.error("Provider setup STK error",e instanceof Error?e.message:"Unknown");
  if(adminClient&&setupPaymentId&&!stkRequestStarted){
   const {data:failedRow,error:failErr}=await adminClient.from("provider_setup_payments")
    .update({payment_status:"failed",result_description:"STK was not submitted to Safaricom; retry is safe.",updated_at:new Date().toISOString()})
    .eq("id",setupPaymentId).eq("payment_status","pending").select("id").maybeSingle();
   if(failErr)console.error("Could not release pre-STK payment attempt",failErr.message);
   if(failedRow&&applicationId){
    const {error:appFailErr}=await adminClient.from("partner_applications")
     .update({provider_setup_payment_status:"failed",updated_at:new Date().toISOString()})
     .eq("id",applicationId);
    if(appFailErr)console.error("Could not mark application setup payment failed",appFailErr.message);
   }
  }
  if(stkRequestStarted)return json({error:"The STK request may have reached Safaricom. Do not retry or make another payment; contact support so the transaction can be reconciled."},503,origin);
  return json({error:"Unable to start provider setup payment. The failed attempt has been released for a safe retry."},500,origin);
 }
});
