"use client";

import { useCallback, useEffect, useState } from "react";

type Sent = { email: string; kind: "first" | "follow_up"; company: string; status: "sending" | "sent"; created_at: string };

// Automatic sending: is it ON, why did it stop, what went out. One button.
export function SendingCard() {
  const [data, setData] = useState<{ enabled: boolean; reason: string; last_run_at: string | null; last_result: string; sent: Sent[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/sending", { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error);
      setData(body);
      setError(null);
    } catch {
      setData(null);
      setError("Couldn't load automatic sending. Refresh the page.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function turn(on: boolean) {
    setBusy(true);
    try {
      const res = await fetch("/api/sending", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on }) });
      if (!res.ok) throw new Error();
      await load();
    } catch {
      setError(on ? "It could not be turned on. Try again." : "It could NOT be stopped. Try again, or delete the drafts in Gmail.");
    } finally {
      setBusy(false);
    }
  }

  // If the state can't be read, the button is always STOP.
  const on = data ? data.enabled : true;

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">
            Automatic sending{" "}
            {data && (
              <span className={`ml-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${data.enabled ? "bg-green-100 text-green-800" : "bg-slate-100 text-slate-600"}`}>
                {data.enabled ? "ON" : "OFF"}
              </span>
            )}
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            At most one first email and two follow-ups per working day. To stop one email, delete its draft in Gmail.
          </p>
        </div>
        {(data || error) && (
          <button
            type="button"
            onClick={() => turn(!on)}
            disabled={busy}
            className={`rounded-md px-4 py-2 text-sm font-medium disabled:opacity-50 ${
              on ? "bg-red-700 text-white hover:bg-red-800" : "border border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
            }`}
          >
            {busy ? "One moment..." : on ? "STOP all sending" : "Turn ON"}
          </button>
        )}
      </div>
      {error && <p role="alert" className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      {data && !data.enabled && data.reason && (
        <p className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">Why it is off: {data.reason}</p>
      )}
      {data?.last_run_at && (
        <p className="mt-3 text-sm text-slate-600">
          Last run, {new Date(data.last_run_at).toLocaleString("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Rome" })}: {data.last_result}
        </p>
      )}
      {data && data.sent.length > 0 && (
        <ul className="mt-3 space-y-1 text-sm text-slate-700">
          {data.sent.map((s) => (
            <li key={`${s.email}-${s.kind}`}>
              {new Date(s.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "Europe/Rome" })}: {s.company},{" "}
              {s.kind === "first" ? "first email" : "follow-up"}
              {s.status === "sending" ? " (not clear if it went out, look in Gmail)" : ""}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
