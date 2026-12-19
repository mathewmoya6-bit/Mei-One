import { createClient } from "npm:@supabase/supabase-js@2";
const URL=Deno.env.get("SUPABASE_URL")??"";
const KEY=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const CALLBACK_TOKEN=Deno.env.get("MPESA_B2C_CALLBACK_TOKEN")??"";
function tokenMatches(req:Request){const supplied=new URL(req.url).searchParams.get("token")??"";if(!CALLBACK_TOKEN||supplied.length!==CALLBACK_TOKEN.length)return false;let diff=0;for(let i=0;i<supplied.length;i++)diff|=supplied.charCodeAt(i)^CALLBACK_TOKEN.charCodeAt(i);return diff===0;}
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
function findParam(items:unknown,name:string):unknown {
 if(!Array.isArray(items)) return undefined;
 const found=items.find((x)=>x&&typeof x==="object"&&String((x as Record<string,unknown>).Key??"").toLowerCase()===name.toLowerCase());
 return found?(found as Record<string,unknown>).Value:undefined;
}
Deno.serve(async(req:Request)=>{
 if(req.method!=="POST") return json({ResultCode:1,ResultDesc:"Method not allowed"},405);
 if(!tokenMatches(req)) return json({ResultCode:1,ResultDesc:"Unauthorized callback"},401);
 if(!URL||!KEY) return json({ResultCode:1,ResultDesc:"Callback unavailable"},503);
 let payload:Record<string,unknown>;
 try { const raw=await req.text(); if(raw.length>30000) return json({ResultCode:1,ResultDesc:"Payload too large"},413); const p=JSON.parse(raw); if(!p||typeof p!=="object"||Array.isArray(p)) throw new Error(); payload=p; }
 catch { return json({ResultCode:1,ResultDesc:"Invalid callback payload"},400); }
 const result=(payload.Result&&typeof payload.Result==="object"?payload.Result:payload) as Record<string,unknown>;
 const originator=String(result.OriginatorConversationID??"").trim();
 if(!originator||originator.length>128) return json({ResultCode:1,ResultDesc:"Missing originator reference"},400);
 const admin=createClient(URL,KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:refund,error}=await admin.from("marketplace_b2c_refunds").select("id,status,amount,recipient_phone").eq("originator_conversation_id",originator).maybeSingle();
 if(error) { console.error("B2C result lookup failed",error.message); return json({ResultCode:1,ResultDesc:"Callback could not be reconciled"},500); }
 if(!refund) return json({ResultCode:0,ResultDesc:"Unknown or already archived originator reference"},200);
 const params=result.ResultParameters&&typeof result.ResultParameters==="object"?(result.ResultParameters as Record<string,unknown>).ResultParameter:undefined;
 const amount=Number(findParam(params,"TransactionAmount"));
 const receipt=String(findParam(params,"TransactionReceipt")??result.TransactionID??"").trim();
 const receiver=String(findParam(params,"ReceiverPartyPublicName")??"");
 const phone=receiver.match(/254[17]\d{8}/)?.[0]??"";
 const {data:finalized,error:finalizeError}=await admin.rpc("mei_finalize_marketplace_b2c_refund",{p_refund_id:refund.id,p_originator_conversation_id:originator,p_result_code:String(result.ResultCode??""),p_transaction_id:receipt||null,p_amount:Number.isFinite(amount)?amount:null,p_receiver_phone:phone||null,p_payload:payload});
 if(finalizeError) { console.error("B2C finalization failed",finalizeError.message); return json({ResultCode:1,ResultDesc:"Result received but local reconciliation failed"},500); }
 if(!finalized?.success&&finalized?.code!=="REFUND_NOT_AWAITING_RESULT") console.error("B2C result requires manual review",finalized);
 return json({ResultCode:0,ResultDesc:"B2C result received and recorded"},200);
});
