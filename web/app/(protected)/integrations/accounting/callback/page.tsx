"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { apiPost, ApiResponseError } from "@/api-client/client";
import { PENDING_PROVIDER_KEY } from "../../_components/AccountingConnectors";

/**
 * OAuth landing page for QuickBooks / Xero. The provider redirects the owner's
 * browser here with ?code&state (QuickBooks adds realmId); this page hands
 * them to the API with the owner's session, which verifies the one-time state.
 */
function Callback() {
  const params = useSearchParams();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current) return; // StrictMode double-invoke: the state is single-use
    sent.current = true;
    const code = params.get("code");
    const state = params.get("state");
    const realmId = params.get("realmId") ?? undefined;
    const denied = params.get("error");
    let provider: string | null = null;
    try { provider = sessionStorage.getItem(PENDING_PROVIDER_KEY); sessionStorage.removeItem(PENDING_PROVIDER_KEY); } catch { /* ignore */ }
    provider = provider ?? (realmId ? "quickbooks" : "xero");

    if (denied) { setError("The connection was cancelled."); return; }
    if (!code || !state) { setError("This page needs to be opened from the accounting provider's sign-in."); return; }

    apiPost(`/api/v1/accounting-sync/${provider}/callback`, { code, state, ...(realmId ? { realmId } : {}) })
      .then(() => router.replace("/integrations"))
      .catch((e) => setError(e instanceof ApiResponseError ? e.message : "Couldn't finish connecting."));
  }, [params, router]);

  return (
    <main className="mx-auto max-w-md px-6 py-16 text-center">
      {error ? (
        <>
          <h1 className="text-lg font-semibold text-slate-950">Connection not completed</h1>
          <p className="mt-2 text-sm text-slate-600" role="alert">{error}</p>
          <Link href="/integrations" className="mt-6 inline-block text-sm font-semibold text-brand-700 underline">Back to Integrations</Link>
        </>
      ) : (
        <p className="text-sm text-slate-600" role="status">Finishing connection…</p>
      )}
    </main>
  );
}

export default function AccountingCallbackPage() {
  return (
    <Suspense fallback={<p className="px-6 py-16 text-center text-sm text-slate-600">Finishing connection…</p>}>
      <Callback />
    </Suspense>
  );
}
