import { getTravelSession, readTravelSessionToken } from "@/lib/supabase/session";
import LitePinGate from "../pin-gate";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export default async function FinancePage() {
  let authorized=false;
  try {const token=await readTravelSessionToken();if(token){const session=await getTravelSession(token);authorized=session.accessKind==="trip"&&session.trip.slug==="japan-2026";}} catch {}
  if(!authorized)return <LitePinGate />;
  return <iframe title="Nioli Finanzas" src="/api/lite-finanzas" className="block w-full border-0" style={{height:"100dvh"}} />;
}
