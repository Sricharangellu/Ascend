"use client";

import { useState } from "react";
import clsx from "clsx";
import { formatMoney } from "@/lib/money";

const PRESETS = [10, 15, 20] as const;

/** Tip in cents for a percentage of the order, rounded to the nearest cent. */
export function tipForPercent(orderCents: number, pct: number): number {
  return Math.round((orderCents * pct) / 100);
}

/**
 * Tip picker for the tender screen: no tip, 10/15/20%, or a custom amount.
 * The server re-validates (tips are capped at 100% of the order), so this is
 * a convenience, not the guard.
 */
export function TipSelector({
  orderCents,
  tipCents,
  onChange,
  disabled,
}: {
  orderCents: number;
  tipCents: number;
  onChange: (tipCents: number) => void;
  disabled?: boolean;
}) {
  const [custom, setCustom] = useState("");
  const [mode, setMode] = useState<"none" | number | "custom">("none");

  const pick = (next: "none" | number | "custom") => {
    setMode(next);
    if (next === "none") onChange(0);
    else if (next === "custom") onChange(Math.max(0, Math.round(parseFloat(custom || "0") * 100)) || 0);
    else onChange(tipForPercent(orderCents, next));
  };

  const chip = (active: boolean) => clsx(
    "min-h-[44px] flex-1 rounded border px-2 text-sm font-medium transition-colors",
    "focus-visible:ring-2 focus-visible:ring-brand-600 focus-visible:outline-none",
    active ? "border-brand-600 bg-brand-50 text-brand-700" : "border-gray-200 text-gray-700 hover:bg-gray-50",
  );

  return (
    <div role="group" aria-label="Tip" className="space-y-2">
      <div className="flex items-baseline justify-between">
        <span className="text-xs font-bold uppercase tracking-wider text-gray-500">Tip</span>
        <span className="text-sm tabular-nums text-gray-700" aria-live="polite">
          {tipCents > 0 ? `+ ${formatMoney(tipCents)}` : "No tip"}
        </span>
      </div>
      <div className="flex gap-2">
        <button type="button" disabled={disabled} aria-pressed={mode === "none"} className={chip(mode === "none")} onClick={() => pick("none")}>
          None
        </button>
        {PRESETS.map((pct) => (
          <button key={pct} type="button" disabled={disabled} aria-pressed={mode === pct} className={chip(mode === pct)} onClick={() => pick(pct)}>
            {pct}%
            <span className="block text-[11px] font-normal text-gray-500">{formatMoney(tipForPercent(orderCents, pct))}</span>
          </button>
        ))}
        <button type="button" disabled={disabled} aria-pressed={mode === "custom"} className={chip(mode === "custom")} onClick={() => pick("custom")}>
          Custom
        </button>
      </div>
      {mode === "custom" && (
        <input
          type="number"
          inputMode="decimal"
          min={0}
          step="0.01"
          value={custom}
          disabled={disabled}
          aria-label="Custom tip amount"
          placeholder="0.00"
          onChange={(e) => {
            setCustom(e.target.value);
            const cents = Math.round(parseFloat(e.target.value || "0") * 100);
            onChange(Number.isFinite(cents) && cents > 0 ? cents : 0);
          }}
          className="w-full rounded border border-gray-300 px-3 py-2 text-sm focus:border-brand-600 focus:outline-none"
        />
      )}
    </div>
  );
}
