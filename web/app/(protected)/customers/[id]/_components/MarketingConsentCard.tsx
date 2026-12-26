"use client";

import { useState } from "react";
import { Card } from "@/components/Card";
import { apiPut, ApiResponseError } from "@/api-client/client";
import type { useToast } from "@/components/Toast";
import { fmtDate } from "@/lib/date";
import type { Customer } from "./shared";

type Channel = "email" | "sms";

/**
 * Record the customer's marketing consent per channel. Off by default; a
 * connected marketing tool (Klaviyo) only ever receives customers with a
 * channel switched on, and switching it off unsubscribes them there.
 */
export function MarketingConsentCard({
  customer,
  onChange,
  addToast,
}: {
  customer: Customer;
  onChange: (next: Pick<Customer, "email_marketing_consent" | "sms_marketing_consent" | "marketing_consent_updated_at">) => void;
  addToast: ReturnType<typeof useToast>["addToast"];
}) {
  const [saving, setSaving] = useState<Channel | null>(null);

  const toggle = async (channel: Channel, value: boolean) => {
    setSaving(channel);
    try {
      const r = await apiPut<{ email_marketing_consent: boolean; sms_marketing_consent: boolean; marketing_consent_updated_at: number }>(
        `/api/v1/customers/${customer.id}/marketing-consent`, { [channel]: value });
      onChange(r);
      addToast({ title: value ? "Consent recorded" : "Consent withdrawn", variant: "success" });
    } catch (e) {
      addToast({ title: e instanceof ApiResponseError ? e.message : "Couldn't save consent", variant: "error" });
    } finally {
      setSaving(null);
    }
  };

  const row = (channel: Channel, label: string, contact: string | null, checked: boolean) => (
    <label className="flex items-start justify-between gap-3 py-2">
      <span>
        <span className="block text-sm font-medium text-slate-900">{label}</span>
        <span className="block text-xs text-slate-500">{contact ?? `No ${channel === "email" ? "email address" : "phone number"} on file`}</span>
      </span>
      <input
        type="checkbox"
        className="mt-1 h-5 w-5"
        checked={checked}
        disabled={saving !== null || !contact}
        onChange={(e) => void toggle(channel, e.target.checked)}
        aria-label={`${label} consent`}
      />
    </label>
  );

  return (
    <Card title="Marketing consent">
      <p className="text-xs text-slate-500">Only switch on what the customer has agreed to.</p>
      <div className="mt-2 divide-y divide-slate-100">
        {row("email", "Marketing emails", customer.email, Boolean(customer.email_marketing_consent))}
        {row("sms", "Marketing texts", customer.phone, Boolean(customer.sms_marketing_consent))}
      </div>
      {customer.marketing_consent_updated_at ? (
        <p className="mt-2 text-xs text-slate-400">Last changed {fmtDate(customer.marketing_consent_updated_at)}</p>
      ) : null}
    </Card>
  );
}
