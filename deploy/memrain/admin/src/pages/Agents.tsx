import { useState } from "react";
import { CredentialsSection } from "./Credentials";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";

// Connect an app (route #agents): the unified credentials view (OAuth clients + legacy API keys)
// with per-credential usage, PAT mint/revoke, and client registration.

export function AgentsPage() {
  const [error, setError] = useState("");

  return (
    <>
      <h1 className="page-title">
        Connect an app{" "}
        <InfoTip label="Connect an app">
          Each app or machine gets its own key: a personal access token for a command-line tool, or an OAuth client for apps
          that sign in through the browser, such as claude.ai and ChatGPT. A secret is shown once when you create it; only a
          hash is stored. Revoke a key here to cut its access at once.
        </InfoTip>
      </h1>
      <PageIntro>The apps and machines allowed to use this brain.</PageIntro>
      {error && <div className="warning-bar">{error}</div>}
      <CredentialsSection setError={setError} />
    </>
  );
}
