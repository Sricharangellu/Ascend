"use client";

import { useCallback, useEffect, useState } from "react";
import { Card } from "@/components/Card";
import { Button } from "@/components/Button";
import { Badge } from "@/components/Badge";
import { apiDelete, apiGet, apiPost, apiPut, ApiResponseError } from "@/api-client/client";
import { fmtDate } from "@/lib/date";

interface KlaviyoStatus {
  connected: boolean;
  status: "active" | "error" | null;
  listName: string | null;
  lastError: string | null;
  lastSyncedAt: number | null;
  consenting: { email: number; sms: number };
}

const message = (e: unknown) => (e instanceof ApiResponseError || e instanceof Error ? e.message : "Something went wrong");

/** Owner-facing Klaviyo connection. Only customers with marketing consent are ever sent. */
export function KlaviyoCard() {
  const [s, setS] = useState<KlaviyoStatus | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [listId, setListId] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    try { setS(await apiGet<KlaviyoStatus>("/api/v1/marketing/klaviyo")); } catch (e) { setNote({ tone: "error", text: message(e) }); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true); setNote(null);
    try { setNote({ tone: "ok", text: await fn() }); await load(); } catch (e) { setNote({ tone: "error", text: message(e) }); }
    setBusy(false);
  };

  return (
    <Card title="Email & SMS marketing — Klaviyo">
      <p className="text-sm text-slate-500">
        Syncs customers who opted in to marketing, and their purchases, so you can run campaigns in Klaviyo.
        Customers without consent are never sent.
      </p>
      {s?.connected ? (
        <div className="mt-3 space-y-2 text-sm">
          <div className="flex items-center gap-2">
            <Badge variant={s.status === "error" ? "red" : "green"}>{s.status === "error" ? "needs attention" : "connected"}</Badge>
            <span className="text-slate-700">List: {s.listName}</span>
          </div>
          <p className="text-slate-500">
            {s.consenting.email} email and {s.consenting.sms} SMS subscribers
            {s.lastSyncedAt ? ` · last sync ${fmtDate(s.lastSyncedAt)}` : ""}
          </p>
          {s.lastError && <p className="text-danger-700">{s.lastError}</p>}
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" disabled={busy}
              onClick={() => void run(async () => `Queued ${(await apiPost<{ queued: number }>("/api/v1/marketing/klaviyo/backfill", {})).queued} customers.`)}>
              Sync existing subscribers
            </Button>
            <Button variant="ghost" size="sm" disabled={busy}
              onClick={() => { if (window.confirm("Disconnect Klaviyo? Profiles already in Klaviyo stay there.")) void run(async () => { await apiDelete("/api/v1/marketing/klaviyo"); return "Disconnected."; }); }}>
              Disconnect
            </Button>
          </div>
        </div>
      ) : (
        <form className="mt-3 space-y-2" onSubmit={(e) => { e.preventDefault(); void run(async () => { await apiPut("/api/v1/marketing/klaviyo", { apiKey: apiKey.trim(), listId: listId.trim() }); setApiKey(""); return "Klaviyo connected."; }); }}>
          <label className="block text-xs font-semibold uppercase tracking-[0.08em] text-slate-500">
            Private API key
            <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="pk_…"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal focus:outline-none focus:ring-2 focus:ring-brand-600" />
          </label>
          <label className="block text-xs font-semibold uppercase tracking-[0.08em] text-slate-500">
            List ID
            <input value={listId} onChange={(e) => setListId(e.target.value)} placeholder="e.g. Xy12Ab"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2 text-sm font-normal normal-case tracking-normal focus:outline-none focus:ring-2 focus:ring-brand-600" />
          </label>
          <Button type="submit" variant="primary" size="sm" disabled={busy || !apiKey || !listId}>Connect Klaviyo</Button>
        </form>
      )}
      {note && <p className={`mt-2 text-sm ${note.tone === "ok" ? "text-success-700" : "text-danger-700"}`} role="status">{note.text}</p>}
    </Card>
  );
}
