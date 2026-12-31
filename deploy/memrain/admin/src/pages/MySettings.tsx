import { useCallback, useId, useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { automationApi } from "../api-automation.ts";
import { DigestSendTo, type SendToCalls } from "../components/DigestSendTo.tsx";
import { TextControl } from "../components/FeatureControls.tsx";
import { InlineSettingsPanel, LockedSetting, useInlineSettings } from "../components/InlineSetting.tsx";
import { OwnAdvice } from "../components/OwnAdvice.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { PagesDownload } from "../components/PagesDownload.tsx";
import { Section } from "../components/Tile.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { useAsync, useNow } from "../hooks.ts";
import { DIGEST_BLOCKED_PAGE, digestLine } from "../lib/automation.ts";
import { errorSentence } from "../lib/error-text.ts";
import { FEATURE_TEXT } from "../lib/feature-text.ts";
import { featureHref, textValue } from "../lib/features.ts";

let toastSeq = 0;

const SEND_TO: SendToCalls = {
  load: api.digestDestinations,
  setChat: api.setDigestDestination,
  setChannel: api.setDigestChannel,
  setEmail: api.setDigestEmail,
  errorText: (e) => (e instanceof Error && e.message === "bad_email" ? "That is not one email address." : "The change was not saved."),
};

/** `#me`: the choices that are yours and no feature of their own. What Memrain does is switched on under Features. */
export function MySettingsPage() {
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const say = useCallback((message: string) => setToast({ id: ++toastSeq, message }), []);
  return (
    <div className="personal-page">
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">My settings</h1>
          <PageIntro>Your morning digest, and the names people use for you. What Memrain does for you is switched on under <a href="#features">Features</a>.</PageIntro>
        </div>
      </div>
      <OwnDigest say={say} />
      <Personal title={FEATURE_TEXT.priorities.name}>
        <p>{FEATURE_TEXT.priorities.purpose} For this an AI model reads your promises, messages, calendar and later notes.</p>
        <OwnAdvice />
      </Personal>
      <AboutMe />
      <Personal title="What Memrain set aside">
        <p>Messages and promises Memrain took off your list, each with the reason. You can bring any of them back.</p>
        <a href="#notifications">See what was set aside</a>
      </Personal>
      <PagesDownload />
      <Toast toast={toast} onClose={closeToast} />
    </div>
  );
}

function Personal({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="panel personal" aria-labelledby={id}>
      <h2 className="panel-title" id={id}>{title}</h2>
      {children}
    </section>
  );
}

function OwnDigest({ say }: { say: (message: string) => void }) {
  const now = useNow(60_000);
  const wanted = useAsync(() => api.digestWanted(), []);
  const daemons = useAsync(() => automationApi.daemons(), [], { intervalMs: 30_000 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const digest = daemons.data?.digest;
  const { name, purpose } = FEATURE_TEXT.digest;
  const change = async (run: () => Promise<unknown>, said: string) => {
    setBusy(true);
    setError("");
    try {
      await run();
      say(said);
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
      wanted.reload();
      daemons.reload();
    }
  };
  return (
    <Personal title={name}>
      <p>{purpose}</p>
      <Section state={wanted}>
        {({ available, on }) => !available
          ? <p className="muted">It is switched off. <a href={featureHref("digest")}>Turn it on under Features</a>.</p>
          : (
            <>
              <button type="button" className={`switch-btn${on ? " on" : ""}`} aria-pressed={on} aria-label={name} disabled={busy}
                onClick={() => void change(() => api.setDigestWanted(!on), `Your morning digest is ${on ? "off" : "on"}.`)}>
                {on ? "On" : "Off"}
              </button>
              {on && digest && digest.blocker !== "not_wanted" && (
                <p className="status-line" role="status">
                  <span className="status-cell">
                    <span className={`dot dot-${digest.on ? "ok" : "warn"}`} aria-hidden="true" />
                    <span>{digestLine(digest, now)}</span>
                  </span>
                  {digest.blocker === "task_off"
                    ? (
                      <button type="button" className="btn btn-primary btn-sm" aria-label="Turn on the morning digest" disabled={busy}
                        onClick={() => void change(() => automationApi.controlDaemon("enable", "digest"), "The morning digest is on. It applies now.")}>
                        Turn on
                      </button>
                    )
                    : digest.blocker !== null && DIGEST_BLOCKED_PAGE[digest.blocker] === "#autonomy" && <a href="#autonomy">Open Tasks</a>}
                </p>
              )}
              {on && <DigestSendTo calls={SEND_TO} telegram={<a href="#services">Services</a>} channels={<a href="#notifications">Problems</a>} />}
            </>
          )}
      </Section>
      {error && <p className="setting-error" role="alert">{error}</p>}
    </Personal>
  );
}

const NAMES_KEY = "MEMRAIN_OWNER_NAMES";

function AboutMe() {
  const settings = useInlineSettings();
  const s = settings.row(NAMES_KEY);
  const now = s ? textValue(s) : "";
  return (
    <InlineSettingsPanel id="about-me" title="About me" settings={settings} keys={[NAMES_KEY]} empty="This server does not keep your names yet."
      help={<>
        Memrain uses these names to tell what was asked of you and what you promised. Add a nickname, a short form or your name in another
        script, separated by commas. Your display name and your own person page are already known.
      </>}>
      {() => s && (
        <div className="field measure-lg">
          <label htmlFor="owner-names">Names people call me</label>
          {s.locked ? <span className="row"><span>{now || "None"}</span><LockedSetting s={s} /></span> : (
            <TextControl key={`${now}:${settings.saves}`} id="owner-names" now={now} name="Names people call me" placeholder="Nickname, name in another script"
              busy={settings.busy} disabled={settings.busy}
              onSave={(v) => void settings.save(s, v === "" ? null : v, v === "" ? "Your names are cleared." : "Your names are saved.")} />
          )}
        </div>
      )}
    </InlineSettingsPanel>
  );
}
