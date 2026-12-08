"use client";

import { useCallback, useEffect, useState } from "react";
import { Card } from "@/components/Card";
import { Button } from "@/components/Button";
import { Badge } from "@/components/Badge";
import { apiDelete, apiGet, apiPost, apiPut, ApiResponseError } from "@/api-client/client";
import { formatMoney } from "@/lib/money";

type Provider = "quickbooks" | "xero";

interface ConnectionStatus {
  provider: Provider;
  configured: boolean;
  connected: boolean;
  status: "connected" | "error" | null;
  companyName: string | null;
  lastError: string | null;
}

interface SyncRun {
  id: string;
  business_day: string;
  status: "posted" | "failed" | "empty";
  remote_id: string | null;
  debit_cents: number;
  error: string | null;
}

interface Mappings {
  mappings: Record<string, string>;
  ledgerAccounts: Array<{ code: string; name: string }>;
}

const LABEL: Record<Provider, string> = { quickbooks: "QuickBooks Online", xero: "Xero" };
/** Remembered across the OAuth round trip so the callback page knows which provider answered. */
export const PENDING_PROVIDER_KEY = "ascend.accounting.pendingProvider";

const message = (e: unknown) => (e instanceof ApiResponseError || e instanceof Error ? e.message : "Something went wrong");

function yesterday(): string {
  const d = new Date(Date.now() - 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Owner-facing QuickBooks / Xero connection, account mapping and daily sync history. */
export function AccountingConnectors() {
  const [items, setItems] = useState<ConnectionStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: ConnectionStatus[] }>("/api/v1/accounting-sync/connections")).items);
    } catch (e) {
      setError(message(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <Card className="p-0">
      <div className="border-b border-slate-200 px-4 py-3">
        <h2 className="text-base font-semibold text-slate-950">Accounting</h2>
        <p className="text-sm text-slate-500">
          Post each day&apos;s sales, tips, refunds and purchasing from Ascend&apos;s ledger to your accounting software as one balanced journal.
        </p>
      </div>
      {error && <p className="px-4 py-3 text-sm text-danger-700" role="alert">{error}</p>}
      <div className="divide-y divide-slate-100">
        {(items ?? []).map((c) => <ProviderRow key={c.provider} status={c} onChanged={load} />)}
        {!items && !error && <p className="px-4 py-4 text-sm text-slate-500">Loading…</p>}
      </div>
    </Card>
  );
}

function ProviderRow({ status, onChanged }: { status: ConnectionStatus; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const name = LABEL[status.provider];

  const connect = async () => {
    setBusy(true); setError(null);
    try {
      const { authorizeUrl } = await apiPost<{ authorizeUrl: string }>(`/api/v1/accounting-sync/${status.provider}/connect`, {});
      try { sessionStorage.setItem(PENDING_PROVIDER_KEY, status.provider); } catch { /* storage blocked: callback falls back to realmId */ }
      window.location.assign(authorizeUrl);
    } catch (e) {
      setError(message(e)); setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm(`Disconnect ${name}? Days already posted stay in ${name}.`)) return;
    setBusy(true);
    try { await apiDelete(`/api/v1/accounting-sync/${status.provider}`); await onChanged(); } catch (e) { setError(message(e)); }
    setBusy(false);
  };

  return (
    <div className="px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold text-slate-950">{name}</p>
            {status.connected
              ? <Badge variant={status.status === "error" ? "red" : "green"}>{status.status === "error" ? "needs attention" : "connected"}</Badge>
              : <Badge variant="gray">not connected</Badge>}
          </div>
          <p className="mt-1 text-xs text-slate-500">
            {status.connected ? (status.companyName ?? "Company connected") : status.configured ? "Daily journal sync" : "Not enabled on this server yet"}
          </p>
          {status.lastError && <p className="mt-1 text-xs text-danger-700">{status.lastError}</p>}
        </div>
        <div className="flex gap-2">
          {status.connected ? (
            <>
              <Button variant="secondary" size="sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
                {open ? "Hide" : "Mapping & sync"}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
            </>
          ) : (
            <Button variant="primary" size="sm" disabled={busy || !status.configured} onClick={() => void connect()}>
              Connect {name}
            </Button>
          )}
        </div>
      </div>
      {error && <p className="mt-2 text-sm text-danger-700" role="alert">{error}</p>}
      {open && status.connected && <MappingAndSync provider={status.provider} onSynced={onChanged} />}
    </div>
  );
}

function MappingAndSync({ provider, onSynced }: { provider: Provider; onSynced: () => Promise<void> }) {
  const [data, setData] = useState<Mappings | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<SyncRun[]>([]);
  const [day, setDay] = useState(yesterday());
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const [m, r] = await Promise.all([
      apiGet<Mappings>(`/api/v1/accounting-sync/${provider}/mappings`),
      apiGet<{ items: SyncRun[] }>(`/api/v1/accounting-sync/${provider}/runs`),
    ]);
    setData(m); setDraft(m.mappings); setRuns(r.items);
  }, [provider]);
  useEffect(() => { void refresh().catch((e) => setNote({ tone: "error", text: message(e) })); }, [refresh]);

  const save = async () => {
    setBusy(true); setNote(null);
    try { await apiPut(`/api/v1/accounting-sync/${provider}/mappings`, { mappings: draft }); setNote({ tone: "ok", text: "Mapping saved." }); await refresh(); }
    catch (e) { setNote({ tone: "error", text: message(e) }); }
    setBusy(false);
  };

  const sync = async () => {
    setBusy(true); setNote(null);
    try {
      const run = await apiPost<SyncRun>(`/api/v1/accounting-sync/${provider}/sync`, { day });
      setNote({ tone: "ok", text: run.status === "empty" ? `Nothing to post for ${day}.` : `Posted ${day} (${formatMoney(run.debit_cents)}).` });
      await refresh(); await onSynced();
    } catch (e) { setNote({ tone: "error", text: message(e) }); await refresh(); }
    setBusy(false);
  };

  if (!data) return <p className="mt-3 text-sm text-slate-500">Loading mapping…</p>;
  const hint = provider === "xero" ? "Xero account code, e.g. 200" : "QuickBooks account ID";

  return (
    <div className="mt-4 grid gap-5 lg:grid-cols-2">
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.08em] text-slate-500">Account mapping</p>
        {data.ledgerAccounts.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">No ledger activity yet — accounts appear here after the first sale.</p>
        ) : (
          <div className="mt-2 space-y-2">
            {data.ledgerAccounts.map((a) => (
              <label key={a.code} className="flex items-center justify-between gap-3 text-sm">
                <span className="text-slate-700"><span className="tabular-nums text-slate-400">{a.code}</span> {a.name}</span>
                <input
                  value={draft[a.code] ?? ""}
                  onChange={(e) => setDraft((d) => ({ ...d, [a.code]: e.target.value }))}
                  placeholder={hint}
                  aria-label={`${name(provider)} account for ${a.code} ${a.name}`}
                  className="w-44 rounded-md border border-slate-300 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-brand-600"
                />
              </label>
            ))}
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => void save()}>Save mapping</Button>
          </div>
        )}
      </div>
      <div>
        <p className="text-xs font-semibold uppercase tracking-[0.08em] text-slate-500">Sync a day</p>
        <p className="mt-1 text-xs text-slate-500">Yesterday syncs automatically each night. A posted day is never sent twice.</p>
        <div className="mt-2 flex items-center gap-2">
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} aria-label="Business day to sync"
            className="rounded-md border border-slate-300 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-brand-600" />
          <Button variant="primary" size="sm" disabled={busy || !day} onClick={() => void sync()}>Sync now</Button>
        </div>
        {note && <p className={`mt-2 text-sm ${note.tone === "ok" ? "text-success-700" : "text-danger-700"}`} role="status">{note.text}</p>}
        <ul className="mt-3 divide-y divide-slate-100 text-sm">
          {runs.slice(0, 7).map((r) => (
            <li key={r.id} className="flex items-center justify-between py-1.5">
              <span className="tabular-nums text-slate-700">{r.business_day}</span>
              <span className="flex items-center gap-2">
                {r.status === "posted" && <span className="tabular-nums text-slate-500">{formatMoney(r.debit_cents)}</span>}
                <Badge variant={r.status === "posted" ? "green" : r.status === "failed" ? "red" : "gray"}>{r.status}</Badge>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const name = (p: Provider) => LABEL[p];
