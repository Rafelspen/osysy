import { NextRequest, NextResponse } from "next/server";
import { runPipelineTick } from "@/lib/pipeline-runner";
import { isScheduler } from "@/lib/cron-auth";
import { errorMessage } from "@/lib/error";

// Monday's automatic run (see "crons" in vercel.json): turns the week's fact-checked
// personal emails into Gmail drafts, so nobody has to click "Run until done".
// It never sends an email.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!isScheduler(req.headers)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    return NextResponse.json(await runPipelineTick({ automatic: true }));
  } catch (err: any) {
    return NextResponse.json({ error: errorMessage(err) }, { status: 500 });
  }
}
