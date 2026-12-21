import { randomBytes, timingSafeEqual } from "crypto";

export const OAUTH_STATE_COOKIE = "obsys_oauth_state";
// Covers both the start route and the callback route.
export const OAUTH_STATE_COOKIE_PATH = "/api/oauth/google";

export function newOAuthState(): string {
  return randomBytes(24).toString("base64url");
}

// True only when Google's returned `state` equals the one this browser was given at the start.
export function oauthStateMatches(fromUrl: string | null, fromCookie: string | undefined): boolean {
  if (!fromUrl || !fromCookie) return false;
  const a = Buffer.from(fromUrl);
  const b = Buffer.from(fromCookie);
  return a.length === b.length && timingSafeEqual(a, b);
}
