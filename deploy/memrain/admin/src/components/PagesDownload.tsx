import { useState } from "react";
import { downloadPages } from "../lib/download.ts";
import { InfoTip } from "./InfoTip.tsx";

const TITLE = "Download the pages";

/** Every page as one ZIP of Markdown files. */
export function PagesDownload() {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const start = async () => {
    setBusy(true);
    setSaid(null);
    const problem = await downloadPages("/admin/api/pages/download");
    setSaid(problem === null ? { ok: true, text: "Your browser started the download." } : { ok: false, text: problem });
    setBusy(false);
  };
  return (
    <section className="panel mb-4">
      <h2 className="panel-title">
        {TITLE}{" "}
        <InfoTip label="the download">
          One ZIP file with a Markdown file for each page, and manifest.json with the counts. Deleted pages are not in it. A page whose
          text is held back, because it is set aside for a check or too long to be checked for passwords, is in it without that text; manifest.json
          counts these.
        </InfoTip>
      </h2>
      <p>Every page in Memrain.</p>
      <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={busy} onClick={() => void start()}>{busy ? "Preparing the file…" : TITLE}</button>
      {busy && <p className="muted small mt-2" role="status">Many pages take a few minutes. Keep this page open.</p>}
      {said && (said.ok ? <p className="muted small mt-2" role="status">{said.text}</p> : <p className="setting-error mt-2" role="alert">{said.text}</p>)}
    </section>
  );
}
