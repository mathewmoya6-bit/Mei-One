import { createClient } from "npm:@supabase/supabase-js@2";
const URL=Deno.env.get("SUPABASE_URL")??"";
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const CALLBACK_TOKEN=Deno.env.get("MPESA_B2C_CALLBACK_TOKEN")??"";
function tokenMatches(req:Request){const supplied=new URL(req.url).searchParams.get("token")??"";if(!CALLBACK_TOKEN||supplied.length!==CALLBACK_TOKEN.length)return false;let diff=0;for(let i=0;i<supplied.length;i++)diff|=supplied.charCodeAt(i)^CALLBACK_TOKEN.charCodeAt(i);return diff===0;}
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
Deno.serve(async(req:Request)=>{
 if(req.method!=="POST") return json({ResultCode:1,ResultDesc:"Method not allowed"},405);
 if(!tokenMatches(req)) return json({ResultCode:1,ResultDesc:"Unauthorized callback"},401);
 if(!URL||!KEY) return json({ResultCode:1,ResultDesc:"Callback unavailable"},503);
 let payload:Record<string,unknown>;
 try { const raw=await req.text(); if(raw.length>20000) return json({ResultCode:1,ResultDesc:"Payload too large"},413); const p=JSON.parse(raw); if(!p||typeof p!=="object"||Array.isArray(p)) throw new Error(); payload=p; }
 catch { return json({ResultCode:1,ResultDesc:"Invalid callback payload"},400); }
 const root=(payload.Result&&typeof payload.Result==="object"?payload.Result:payload) as Record<string,unknown>;
 const originator=String(root.OriginatorConversationID??"").trim();
 if(!originator||originator.length>128) return json({ResultCode:1,ResultDesc:"Missing originator reference"},400);
 const admin=createClient(URL,KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:refund,error}=await admin.from("marketplace_b2c_refunds").select("id,status").eq("originator_conversation_id",originator).maybeSingle();
 if(error) { console.error("B2C timeout lookup failed",error.message); return json({ResultCode:1,ResultDesc:"Timeout could not be reconciled"},500); }
 if(!refund) return json({ResultCode:0,ResultDesc:"Unknown originator reference"},200);
 if(["succeeded","failed"].includes(refund.status)) return json({ResultCode:0,ResultDesc:"Refund already finalized"},200);
 const {error:updateError}=await admin.from("marketplace_b2c_refunds").update({status:"timeout_unknown",timeout_payload:payload,last_error:"Safaricom queue timeout callback received; final transaction state remains unknown. Reconcile before retry.",updated_at:new Date().toISOString()}).eq("id",refund.id).in("status",["submitting","submitted","timeout_unknown"]);
 if(updateError) { console.error("B2C timeout persistence failed",updateError.message); return json({ResultCode:1,ResultDesc:"Timeout could not be saved"},500); }
 return json({ResultCode:0,ResultDesc:"Timeout recorded as unknown; no retry initiated"},200);
});
