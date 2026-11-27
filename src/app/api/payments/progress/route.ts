import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { trackedOrders } from "@/lib/payment-progress";

export const dynamic = "force-dynamic";

// The signed-in customer's payments in progress, polled by the floating tracker.
export async function GET() {
  const user = await currentUser();
  if (!user) return NextResponse.json({ orders: [] }, { status: 401 });
  return NextResponse.json({ orders: await trackedOrders(db, user.id) }, { headers: { "cache-control": "no-store" } });
}
