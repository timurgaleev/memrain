import { useState } from "react";
import { api } from "../api.ts";
import { describeError, useAsync } from "../hooks.ts";
import type { OnboardingStatus } from "../admin-types.ts";
import { appSetupTabs, firstTab, type NewCredential } from "../lib/app-setup.ts";
import { CopyField } from "./CopyField.tsx";
import { Tabs } from "./Tabs.tsx";

// After a key or an OAuth app is created: the setup for each client, ready to
// copy. The secret is in it, and like the secret it is shown only until the
// dialog closes.
export function AppSetup({ cred }: { cred: NewCredential }) {
  const status = useAsync<OnboardingStatus>((signal) => api.onboarding(signal), []);
  const [sel, setSel] = useState<number | null>(null);
  if (status.data === null) {
    return status.status === "error"
      ? (
        <div className="tile-error mt-3" role="alert">
          <span>Could not read the server address for the setup: {describeError(status.error)}</span>
          <button type="button" className="btn-link" onClick={status.reload}>Retry</button>
        </div>
      )
      : <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div>;
  }
  const tabs = appSetupTabs(status.data.mcp_url, cred);
  const selected = sel ?? Math.max(0, tabs.findIndex((t) => t.id === firstTab(cred)));
  const tab = tabs[selected]!;
  return (
    <section className="app-setup" aria-labelledby="app-setup-title">
      <h3 id="app-setup-title" className="section-title mt-3">Set it up in your app</h3>
      <Tabs label="Set it up in your app" titles={tabs.map((t) => t.label)} selected={selected} onSelect={setSel}>
        {tab.warning && <p className="warning-bar" role="status">{tab.warning}</p>}
        {tab.steps.length > 0 && <ol className="conn-steps">{tab.steps.map((s) => <li key={s}>{s}</li>)}</ol>}
        {tab.copies.map((c) => (
          <div key={c.label} className="mt-2">
            <div className="field-label">{c.label}</div>
            <CopyField label={c.label} value={c.text} multiline={c.multiline ?? false} />
          </div>
        ))}
      </Tabs>
      <p className="hint">Shown once: closing this dialog clears the secret from the page. Check the connection by asking the app to call memrain’s whoami tool.</p>
    </section>
  );
}
