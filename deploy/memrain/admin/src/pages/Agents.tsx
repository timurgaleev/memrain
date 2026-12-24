import { CredentialsSection } from "./Credentials";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";

// Connect an app (route #agents): every app that signs in and every key, with
// its use, permissions and revoke, and the two dialogs that add a new one.

export function AgentsPage() {
  return (
    <>
      <h1 className="page-title">
        Connect an app{" "}
        <InfoTip label="Connect an app">
          An app such as Claude or ChatGPT signs in through the browser. A tool such as Cursor, or a script, uses a key. Give each one its
          own, so you can cut off one without touching the rest. Permissions chooses what it can see; Manage has Revoke, which stops it
          at once.
        </InfoTip>
      </h1>
      <PageIntro>The apps and tools that may use this brain.</PageIntro>
      <CredentialsSection />
    </>
  );
}
