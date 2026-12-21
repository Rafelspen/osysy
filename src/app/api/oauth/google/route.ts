import { NextRequest, NextResponse } from "next/server";
import { getAuthUrl } from "@/lib/google-oauth";
import { newOAuthState, OAUTH_STATE_COOKIE, OAUTH_STATE_COOKIE_PATH } from "@/lib/oauth-state";
import { errorMessage } from "@/lib/error";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const state = newOAuthState();
    const res = NextResponse.redirect(getAuthUrl(state));
    res.cookies.set(OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: "lax", // still sent when Google redirects back to the callback
      secure: req.nextUrl.protocol === "https:",
      path: OAUTH_STATE_COOKIE_PATH,
      maxAge: 600,
    });
    return res;
  } catch (err) {
    return NextResponse.redirect(`${req.nextUrl.origin}/connect?error=${encodeURIComponent(errorMessage(err))}`);
  }
}
