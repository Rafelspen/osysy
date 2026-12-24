import { NextRequest, NextResponse } from "next/server";
import { runSending } from "@/lib/sending";
import { isScheduler } from "@/lib/cron-auth";
import { errorMessage } from "@/lib/error";

// Working days, twice (see "crons" in vercel.json). Sends only what was approved for today,
// and only while automatic sending is ON.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!isScheduler(req.headers)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await runSending());
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) }, { status: 500 });
  }
}
