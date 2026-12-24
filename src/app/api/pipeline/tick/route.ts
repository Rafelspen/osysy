import { NextRequest, NextResponse } from "next/server";
import { runPipelineTick } from "@/lib/pipeline-runner";
import { isScheduler } from "@/lib/cron-auth";
import { errorMessage } from "@/lib/error";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function handle(req: NextRequest) {
  if (!isScheduler(req.headers)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const summary = await runPipelineTick();
    return NextResponse.json(summary);
  } catch (err: any) {
    return NextResponse.json({ error: errorMessage(err) }, { status: 500 });
  }
}

// Vercel Cron calls with GET; every other scheduler here uses POST.
export const GET = handle;
export const POST = handle;
