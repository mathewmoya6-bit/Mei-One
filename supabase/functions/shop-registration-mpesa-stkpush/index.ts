import { createClient } from "npm:@supabase/supabase-js@2.45.4";
const URL=Deno.env.get("SUPABASE_URL")??"";
const ANON=Deno.env.get("SUPABASE_ANON_KEY")??"";
const SERVICE=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const KEY=Deno.env.get("MPESA_CONSUMER_KEY")??"";
const SECRET=Deno.env.get("MPESA_CONSUMER_SECRET")??"";
const PASSKEY=Deno.env.get("MPESA_PASSKEY")??"";
const SHORTCODE=Deno.env.get("MPESA_SHORTCODE")??"4095377";
const ENV=(Deno.env.get("MPESA_ENV")??"sandbox").toLowerCase();
const BASE=ENV==="production"?"https://api.safaricom.co.ke":"https://sandbox.safaricom.co.ke";
const CALLBACK=URL.replace(/\/+$/,"")+"/functions/v1/shop-registration-mpesa-callback";
const json=(b:unknown,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
const clean=(v:unknown)=>typeof v==="string"?v.trim():"";
function phone(v:unknown){let x=clean(v).replace(/\D/g,"");if(x.startsWith("0"))x="254"+x.slice(1);else if(x.startsWith("7")||x.startsWith("1"))x="254"+x;return /^254[17]\d{8}$/.test(x)?x:null;}
function stamp(){const p=new Intl.DateTimeFormat("en-GB",{timeZone:"Africa/Nairobi",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const o:Record<string,string>={};for(const x of p)if(x.type!=="literal")o[x.type]=x.value;return o.year+o.month+o.day+o.hour+o.minute+o.second;}
async function getJson(url:string,init:RequestInit){const r=await fetch(url,init);const t=await r.text();let j:Record<string,unknown>;try{j=JSON.parse(t)}catch{throw new Error("Invalid Safaricom response")};if(!r.ok)throw new Error("Safaricom HTTP "+r.status);return j;}
async function token(){const r=await getJson(BASE+"/oauth/v1/generate?grant_type=client_credentials",{headers:{Authorization:"Basic "+btoa(KEY+":"+SECRET)}});if(!r.access_token)throw new Error("Daraja token unavailable");return String(r.access_token);}
Deno.serve(async req=>{
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 if(!URL||!ANON||!SERVICE||!KEY||!SECRET||!PASSKEY||SHORTCODE!=="4095377"||!["production","sandbox"].includes(ENV))return json({error:"M-Pesa shop payment service is not configured"},503);
 const bearer=req.headers.get("authorization")??"";if(!/^Bearer\s+/i.test(bearer))return json({error:"Sign in required"},401);
 const tokenValue=bearer.replace(/^Bearer\s+/i,"").trim();
 const userClient=createClient(URL,ANON,{global:{headers:{Authorization:"Bearer "+tokenValue}},auth:{persistSession:false,autoRefreshToken:false}});
 const {data:userData,error:userError}=await userClient.auth.getUser(tokenValue);
 if(userError||!userData.user)return json({error:"Invalid session"},401);
 const {data:isAdmin,error:adminError}=await userClient.rpc("is_admin");
 if(adminError||isAdmin!==true)return json({error:"Administrator access required"},403);
 const body=await req.json().catch(()=>null);const shopId=clean(body?.shop_id);
 if(!/^[0-9a-f-]{36}$/i.test(shopId))return json({error:"Valid shop_id required"},400);
 const admin=createClient(URL,SERVICE,{auth:{persistSession:false,autoRefreshToken:false}});
 let paymentId:string|null=null;let targetShopId:string|null=null;let stkStarted=false;let approvedTestShop=false;
 try{
  const {data:shop,error:shopError}=await admin.from("marketplace_shops").select("id,owner_user_id,shop_name,shop_type,category,status,mpesa_phone").eq("id",shopId).maybeSingle();
  if(shopError)throw shopError;if(!shop)return json({error:"Shop not found"},404);targetShopId=shop.id;
  const currentStatus=String(shop.status??"").toLowerCase();
  approvedTestShop=
    shop.id==="09b9f848-0c7d-465f-b6c1-7cb4d16ccee6" &&
    String(shop.shop_name??"").trim().toLowerCase()==="mei press enterprises" &&
    currentStatus==="approved";
  if(!approvedTestShop && !["pending","failed_payment"].includes(currentStatus))
    return json({error:"Shop is not eligible for setup payment from its current status: "+shop.status},409);
  const {data:ownerProfile,error:profileError}=await admin.from("profiles").select("phone").eq("id",shop.owner_user_id).maybeSingle();
  if(profileError)throw profileError;
  const msisdn=phone(shop.mpesa_phone) ?? phone(ownerProfile?.phone);
  if(!msisdn)return json({error:"The shop M-Pesa number and account phone are missing or invalid. Update the separate M-Pesa number in Marketplace Administration."},422);
  const kind=(String(shop.shop_type??"")+" "+String(shop.category??"")).toLowerCase();
  const amount=/business|supplier|wholesale/.test(kind)?2500:1000;
  const {data:active,error:activeError}=await admin.from("marketplace_shop_setup_payments").select("id,payment_status,account_reference").eq("shop_id",shop.id).in("payment_status",["pending","processing"]).order("created_at",{ascending:false}).limit(1);
  if(activeError)throw activeError;
  if(active?.length)return json({error:"An STK request is already active for this shop. Check the owner's phone or reconcile the existing request before retrying.",payment_status:active[0].payment_status,reference:active[0].account_reference},409);
  const reference="MSHOP"+crypto.randomUUID().replace(/-/g,"").slice(0,10).toUpperCase();
  const {data:payment,error:insertError}=await admin.from("marketplace_shop_setup_payments").insert({shop_id:shop.id,owner_user_id:shop.owner_user_id,amount,currency:"KES",payment_status:"pending",phone_number:msisdn,account_reference:reference,initiated_at:new Date().toISOString()}).select("id").single();
  if(insertError)throw insertError;paymentId=payment.id;
  // Existing approved test shop remains approved while its outstanding
  // setup fee is collected. Other pending applications retain the normal flow.
  if(!approvedTestShop){
   const {error:statusError}=await admin.from("marketplace_shops").update({status:"awaiting_payment",updated_at:new Date().toISOString()}).eq("id",shop.id).in("status",["pending","failed_payment"]);
   if(statusError)throw statusError;
  }
  const ts=stamp(),access=await token(),password=btoa(SHORTCODE+PASSKEY+ts);stkStarted=true;
  const daraja=await getJson(BASE+"/mpesa/stkpush/v1/processrequest",{method:"POST",headers:{Authorization:"Bearer "+access,"Content-Type":"application/json"},body:JSON.stringify({BusinessShortCode:SHORTCODE,Password:password,Timestamp:ts,TransactionType:"CustomerPayBillOnline",Amount:amount,PartyA:msisdn,PartyB:SHORTCODE,PhoneNumber:msisdn,CallBackURL:CALLBACK,AccountReference:reference,TransactionDesc:"MEI One shop registration/setup"})});
  const checkout=clean(daraja.CheckoutRequestID),merchant=clean(daraja.MerchantRequestID);
  if(String(daraja.ResponseCode)!=="0"||!checkout||!merchant){
   await admin.from("marketplace_shop_setup_payments").update({payment_status:"failed",result_code:clean(daraja.ResponseCode),result_description:clean(daraja.ResponseDescription),updated_at:new Date().toISOString()}).eq("id",payment.id).eq("payment_status","pending");
   if(!approvedTestShop)await admin.from("marketplace_shops").update({status:"pending",updated_at:new Date().toISOString()}).eq("id",shop.id).eq("status","awaiting_payment");
   return json({error:"Safaricom did not accept the STK request. You may retry approval.",details:clean(daraja.ResponseDescription)},502);
  }
  const {error:updateError}=await admin.from("marketplace_shop_setup_payments").update({payment_status:"processing",checkout_request_id:checkout,merchant_request_id:merchant,updated_at:new Date().toISOString()}).eq("id",payment.id);
  if(updateError)return json({error:"Safaricom accepted the prompt, but its reference could not be saved. Do not retry; reconcile reference "+reference},503);
  const {data:early,error:earlyError}=await admin.from("marketplace_shop_mpesa_callback_inbox").select("payload").eq("checkout_request_id",checkout).is("processed_at",null).maybeSingle();
  if(earlyError){console.error("Could not inspect early shop callback inbox",earlyError.message);}
  else if(early?.payload){
   try{
    const replay=await fetch(CALLBACK,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(early.payload),signal:AbortSignal.timeout(25000)});
    if(!replay.ok)console.error("Early shop callback replay returned HTTP",replay.status);
   }catch(replayError){console.error("Early shop callback replay deferred",replayError);}
  }
  return json({success:true,message:"M-Pesa STK prompt sent to the shop owner's registered phone. The shop will be approved only after verified payment.",amount,currency:"KES",phone:msisdn,reference,payment_status:"processing"});
 }catch(e){
  console.error("Shop setup STK error",e instanceof Error?e.message:"unknown");
  if(paymentId&&!stkStarted){
   await admin.from("marketplace_shop_setup_payments").update({payment_status:"failed",result_description:"STK was not submitted; safe to retry",updated_at:new Date().toISOString()}).eq("id",paymentId).eq("payment_status","pending");
   if(targetShopId && !approvedTestShop)await admin.from("marketplace_shops").update({status:"pending",updated_at:new Date().toISOString()}).eq("id",targetShopId).eq("status","awaiting_payment");
  }
  return json({error:stkStarted?"STK outcome may be uncertain. Do not send another prompt until reconciled.":"Unable to start shop setup payment."},503);
 }
});