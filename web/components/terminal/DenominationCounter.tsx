"use client";

import { useEffect, useMemo, useState } from "react";
import { apiGet } from "@/api-client/client";
import { formatMoney } from "@/lib/money";

export interface DenominationLine {
  valueCents: number;
  count: number;
}

interface Denomination {
  valueCents: number;
  kind: "note" | "coin";
  label: string;
}

/**
 * Count the drawer note-by-note and coin-by-coin (Lightspeed-style close).
 * Reports the running total and the breakdown upward; the server re-tallies
 * the breakdown, so this total is a preview, never the source of truth.
 */
export function DenominationCounter({
  onChange,
}: {
  onChange: (totalCents: number, lines: DenominationLine[]) => void;
}) {
  const [denoms, setDenoms] = useState<Denomination[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [counts, setCounts] = useState<Record<number, string>>({});

  useEffect(() => {
    let live = true;
    apiGet<{ currency: string; denominations: Denomination[] }>("/api/v1/outlets/denominations")
      .then((r) => { if (live) setDenoms(r.denominations); })
      .catch(() => { if (live) setLoadError("Couldn't load denominations — enter the counted total instead."); });
    return () => { live = false; };
  }, []);

  const lines = useMemo<DenominationLine[]>(
    () => (denoms ?? []).map((d) => ({ valueCents: d.valueCents, count: Math.max(0, Math.floor(Number(counts[d.valueCents] || 0))) })),
    [denoms, counts],
  );
  const total = useMemo(() => lines.reduce((t, l) => t + l.valueCents * l.count, 0), [lines]);

  useEffect(() => { onChange(total, lines); }, [total, lines, onChange]);

  if (loadError) return <p className="text-xs text-red-600">{loadError}</p>;
  if (!denoms) return <p className="text-xs text-[#888]">Loading denominations…</p>;

  return (
    <fieldset className="rounded-lg border border-[#F0F0F0] px-4 py-3">
      <legend className="px-1 text-xs font-bold uppercase tracking-wider text-[#888]">Count by denomination</legend>
      <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm">
        {denoms.map((d) => {
          const id = `denom-${d.valueCents}`;
          const count = Number(counts[d.valueCents] || 0);
          return (
            <div key={d.valueCents} className="flex items-center justify-between gap-2">
              <label htmlFor={id} className="w-16 text-[#555]">{d.label}</label>
              <input
                id={id}
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                value={counts[d.valueCents] ?? ""}
                onChange={(e) => setCounts((c) => ({ ...c, [d.valueCents]: e.target.value }))}
                placeholder="0"
                aria-label={`Number of ${d.label} ${d.kind}s`}
                className="w-16 rounded border border-[#D9D9D9] px-2 py-1 text-right text-sm focus:border-brand-600 focus:outline-none"
              />
              <span className="w-20 text-right tabular-nums text-[#888]">{count > 0 ? formatMoney(d.valueCents * count) : "—"}</span>
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex justify-between border-t border-[#E8E8E8] pt-2 text-sm font-semibold text-[#111]" aria-live="polite">
        <span>Counted cash</span>
        <span className="tabular-nums">{formatMoney(total)}</span>
      </div>
    </fieldset>
  );
}
