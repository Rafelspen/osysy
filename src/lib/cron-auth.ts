import { timingSafeEqual } from "crypto";

function secretsMatch(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Accepts the secret either as `x-cron-secret: <secret>` (GitHub Actions or any
// external scheduler) or as `Authorization: Bearer <secret>`, which is what
// Vercel Cron sends automatically when a CRON_SECRET variable exists.
export function isScheduler(headers: Headers): boolean {
  const bearer = headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  return secretsMatch(headers.get("x-cron-secret") ?? bearer, process.env.CRON_SECRET);
}
