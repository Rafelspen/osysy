import { NextRequest, NextResponse } from "next/server";

// A single username/password gate in front of the whole app (every page and API route),
// checked once here rather than in each route — the simplest way to keep this dashboard
// from being open to anyone who finds the URL, without building real multi-user accounts.
//
// Off by default: if BASIC_AUTH_USER/BASIC_AUTH_PASSWORD aren't set (e.g. local dev), the
// app behaves exactly as before — no login, no change. Set both in Vercel (Production, as
// normal variables) to turn it on.
//
// A few paths are never gated, because the caller isn't a browser that could have already
// signed in:
//   - /api/pipeline/tick — called by your scheduler with its own CRON_SECRET header, not
//     a username/password. Gating it would silently stop every automatic pipeline run.
//   - /api/pipeline/weekly — the same, called by Vercel Cron on Mondays.
//   - /api/sending/run — the same, called by Vercel Cron on working days.
//   - /api/oauth/google/callback — Google redirects here itself after you approve access;
//     it only accepts a sign-in that this browser started (a one-time "state" cookie set by
//     /api/oauth/google, which is behind this login), not this login itself.
//   - /privacy, /terms — kept public because Google's OAuth consent screen and app review
//     need to open the privacy policy link without hitting a login (README §1.1). Not
//     linked from your outreach emails, so this isn't about email recipients.
export const PUBLIC_PATHS = new Set(["/api/pipeline/tick", "/api/pipeline/weekly", "/api/sending/run", "/api/oauth/google/callback", "/privacy", "/terms"]);

// A page on another website can make your browser POST here, and a browser that is signed in
// sends its login along automatically — that is how a stranger's page could change your
// template or point the app at a different Sheet. Browsers label every request with where it
// came from (Sec-Fetch-Site, or Origin on older ones), so anything that did not come from
// this site is refused. Requests with no label at all (your scheduler, curl) are not browsers
// and are left to their own secret. Reads (GET) are never refused: Google returns you to the
// callback with a plain cross-site GET.
export function isCrossSiteWrite(method: string, headers: Headers, ownOrigin: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const site = headers.get("sec-fetch-site");
  if (site) return site !== "same-origin" && site !== "none";
  const origin = headers.get("origin");
  return !!origin && origin !== ownOrigin;
}

// Pure — decodes a "Basic <base64>" Authorization header and checks it against the
// configured credentials. Split out from middleware() so it's unit-testable without a
// real Next.js request/response (see the test suite for this file).
export function checkBasicAuth(header: string | null, user: string, pass: string): boolean {
  if (!header?.startsWith("Basic ")) return false;
  try {
    const decoded = atob(header.slice(6));
    const sep = decoded.indexOf(":");
    if (sep === -1) return false;
    return decoded.slice(0, sep) === user && decoded.slice(sep + 1) === pass;
  } catch {
    return false; // malformed base64
  }
}

function unauthorized(): NextResponse {
  return new NextResponse("Authentication required.", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="obsys", charset="UTF-8"' },
  });
}

export function middleware(req: NextRequest): NextResponse {
  if (isCrossSiteWrite(req.method, req.headers, req.nextUrl.origin)) {
    return new NextResponse("Cross-site request refused.", { status: 403 });
  }
  if (PUBLIC_PATHS.has(req.nextUrl.pathname)) return NextResponse.next();

  const user = process.env.BASIC_AUTH_USER;
  const pass = process.env.BASIC_AUTH_PASSWORD;
  if (!user || !pass) return NextResponse.next(); // not configured — stay open, as before

  if (checkBasicAuth(req.headers.get("authorization"), user, pass)) return NextResponse.next();
  return unauthorized();
}

export const config = {
  // Everything except Next.js' own static/image assets and the favicon — those never carry
  // lead data and gating them just adds an extra round trip on every page load.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
