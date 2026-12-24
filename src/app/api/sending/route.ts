import { NextRequest, NextResponse } from "next/server";
import { getSendingState, recentSent, setSending, settleUnknown } from "@/lib/sending";
import { errorMessage } from "@/lib/error";

// The ON / OFF switch on the dashboard, and the list of what went out.
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [state, sent] = await Promise.all([getSendingState(), recentSent()]);
    return NextResponse.json({ enabled: state.enabled, reason: state.reason, last_run_at: state.last_run_at, last_result: state.last_result, sent });
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (typeof body?.on !== "boolean") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  try {
    if (body.on) await settleUnknown();
    await setSending(body.on, body.on ? "" : "You stopped it.");
    return NextResponse.json({ ok: true, enabled: body.on });
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) }, { status: 500 });
  }
}
