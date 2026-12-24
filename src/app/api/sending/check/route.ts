import { NextRequest, NextResponse } from "next/server";
import { getAuthorizedClient } from "@/lib/google-oauth";
import { earlierContact } from "@/lib/sending";
import { errorMessage } from "@/lib/error";

// Only looks: what the "already contacted" check finds in the real Gmail for one address.
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const email = req.nextUrl.searchParams.get("email")?.trim().toLowerCase() ?? "";
  if (!/^[^\s@:"(){}]+@[^\s@:"(){}]+$/.test(email)) return NextResponse.json({ error: "Give one email address." }, { status: 400 });
  try {
    return NextResponse.json(await earlierContact(await getAuthorizedClient(), email));
  } catch (err) {
    return NextResponse.json({ error: errorMessage(err) }, { status: 500 });
  }
}
