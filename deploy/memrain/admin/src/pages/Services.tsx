import { useState } from "react";
import { PageIntro } from "../components/PageIntro.tsx";
import { TelegramCard } from "./ConnectionTelegram.tsx";
import { EmailCard } from "./ConnectionEmail.tsx";
import { WebhooksSection } from "./ConnectionWebhooks.tsx";
import { actionError } from "./connection-actions.ts";

/** What Memrain sends and receives messages through: Telegram, email and the VoiceNotes address. */
export function ServicesPage() {
  const [flash, setFlash] = useState<{ ok: boolean; message: string } | null>(null);
  const calls = {
    onDone: (message: string) => setFlash({ ok: true, message }),
    onError: (e: unknown) => setFlash({ ok: false, message: actionError(e) }),
  };
  return (
    <>
      <h1 className="page-title">Services</h1>
      <PageIntro>The Telegram bot, the mail server, and the address VoiceNotes sends to.</PageIntro>
      <p className="muted small mb-3">The Slack, Teams and Google Chat channels that hear about problems are under <a href="#notifications">Where problems are sent</a>.</p>
      {flash && (
        <div className={flash.ok ? "notice" : "warning-bar"} role={flash.ok ? "status" : "alert"}>
          {flash.message}
          <button className="btn-link flash-dismiss" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}
      <TelegramCard {...calls} />
      <EmailCard {...calls} />
      <WebhooksSection {...calls} />
    </>
  );
}
