import { NextRequest, NextResponse } from "next/server";
import { handleOAuthCallback } from "@/lib/google-oauth";
import { oauthStateMatches, OAUTH_STATE_COOKIE, OAUTH_STATE_COOKIE_PATH } from "@/lib/oauth-state";
import { errorMessage } from "@/lib/error";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const error = req.nextUrl.searchParams.get("error");
  const origin = req.nextUrl.origin;

  // The state cookie is single-use: gone after this request, whatever the outcome.
  const finish = (path: string) => {
    const res = NextResponse.redirect(`${origin}${path}`);
    res.cookies.set(OAUTH_STATE_COOKIE, "", { path: OAUTH_STATE_COOKIE_PATH, maxAge: 0 });
    return res;
  };

  if (error) {
    return finish(`/connect?error=${encodeURIComponent(error)}`);
  }
  if (!code) {
    return finish("/connect?error=missing_code");
  }
  // This route has to stay reachable without the dashboard login (Google redirects here), so
  // without this check anyone holding a valid Google code could connect their own account.
  if (!oauthStateMatches(req.nextUrl.searchParams.get("state"), req.cookies.get(OAUTH_STATE_COOKIE)?.value)) {
    return finish("/connect?error=" + encodeURIComponent("Sign-in could not be verified — start again with Connect Gmail."));
  }

  try {
    await handleOAuthCallback(code);
    return finish("/connect?connected=gmail");
  } catch (err: any) {
    return finish(`/connect?error=${encodeURIComponent(errorMessage(err))}`);
  }
}
