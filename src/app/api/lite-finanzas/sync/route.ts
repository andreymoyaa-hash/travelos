import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getTravelSession, readTravelSessionToken } from "@/lib/supabase/session";
import { createTravelClient } from "@/lib/supabase/server";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const BUCKET="nioli-finance-receipts", TABLE="nioli_finance_snapshots";
const reply=(body:unknown,status=200)=>NextResponse.json(body,{status,headers:{"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"}});
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const photoKey=/^[a-f0-9]{64}\.(jpg|png|webp|heic|heif|gif)$/;
async function context(){
 const token=await readTravelSessionToken();if(!token)throw Error("AUTH");
 const session=await getTravelSession(token);if(session.trip.slug!=="japan-2026")throw Error("AUTH");
 return {client:createTravelClient(token),trip:session.trip.id,participant:session.participant.id,canWrite:["owner","editor"].includes(session.participant.role)};
}
function originOK(r:Request){try{const o=new URL(r.headers.get("origin")||"");return o.host===r.headers.get("host")&&(o.protocol==="https:"||o.hostname==="localhost");}catch{return false}}
function fail(e:unknown){return reply({error:e instanceof Error&&["AUTH","INVALID_SESSION","UNAUTHENTICATED"].includes(e.message)?"Inicia sesión con tu PIN.":"No se pudo acceder a Supabase."},e instanceof Error&&["AUTH","INVALID_SESSION","UNAUTHENTICATED"].includes(e.message)?401:502)}
export async function GET(request:Request){
 try{
  const c=await context(),key=new URL(request.url).searchParams.get("photo");
  if(key!==null){if(!photoKey.test(key))return reply({error:"Foto inválida."},400);const {data,error}=await c.client.storage.from(BUCKET).createSignedUrl(c.trip+"/"+c.participant+"/"+key,120);if(error||!data)return reply({error:"Foto no disponible."},404);return reply({url:data.signedUrl});}
  const {data,error}=await c.client.from(TABLE).select("revision,state").eq("trip_id",c.trip).eq("participant_id",c.participant).maybeSingle();
  if(error)throw error;return reply({snapshot:data??null,canWrite:c.canWrite});
 }catch(e){return fail(e)}
}
export async function POST(request:Request){
 if(!originOK(request))return reply({error:"Origen no autorizado."},403);
 try{
  const c=await context();if(!c.canWrite)return reply({error:"Tu PIN no permite guardar cambios."},403);
  const raw=await request.text();if(raw.length>3000000)return reply({error:"Registro demasiado grande. Exporta un respaldo."},413);
  let b;try{b=JSON.parse(raw)}catch{return reply({error:"Datos inválidos."},400)}
  if(b?.action==="photo"){
   if(typeof b.key!=="string"||!photoKey.test(b.key))return reply({error:"Foto inválida."},400);
   const folder=c.trip+"/"+c.participant,path=folder+"/"+b.key;
   const existing=await c.client.storage.from(BUCKET).list(folder,{search:b.key,limit:10});
   if(existing.error)throw existing.error;
   if(existing.data?.some(x=>x.name===b.key))return reply({exists:true});
   const {data,error}=await c.client.storage.from(BUCKET).createSignedUploadUrl(path,{upsert:false});if(error||!data)throw error??Error("SIGN");
   return reply({url:data.signedUrl});
  }
  if(b?.action!=="save"||!(b.expected===null||(typeof b.expected==="string"&&uuid.test(b.expected))))return reply({error:"Versión inválida."},400);
  const s=b.state;
  if(!s||!Array.isArray(s.records)||s.records.length>1500||!Array.isArray(s.payments)||s.payments.length>5000||!s.settings||typeof s.settings!=="object"||Array.isArray(s.settings))return reply({error:"Registro inválido."},400);
  const ids=new Set<string>();
  for(const r of s.records){
   if(!r||typeof r.id!=="string"||!r.id||r.id.length>200||ids.has(r.id)||r.image!=null||(r.cloudPhoto!=null&&(typeof r.cloudPhoto!=="string"||!photoKey.test(r.cloudPhoto))))return reply({error:"Factura inválida."},400);
   ids.add(r.id);
  }
  const revision=randomUUID(),changes={revision,state:{records:s.records,payments:s.payments,settings:s.settings},updated_at:new Date().toISOString()};
  const q=b.expected===null
   ?await c.client.from(TABLE).insert({trip_id:c.trip,participant_id:c.participant,...changes}).select("revision").maybeSingle()
   :await c.client.from(TABLE).update(changes).eq("trip_id",c.trip).eq("participant_id",c.participant).eq("revision",b.expected).select("revision").maybeSingle();
  if(q.error?.code==="23505")return reply({error:"Otro dispositivo guardó una versión más reciente."},409);
  if(q.error)throw q.error;
  if(!q.data)return reply({error:"Otro dispositivo guardó una versión más reciente."},409);
  return reply({revision});
 }catch(e){return fail(e)}
}
