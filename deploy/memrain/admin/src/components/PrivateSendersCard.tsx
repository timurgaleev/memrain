import { useId, useRef, useState } from "react";
import { isSender, listEntries, notASender, savedSenders } from "../lib/private-senders.ts";
import { textValue } from "../lib/features.ts";
import { editMode, type SettingView } from "../lib/settings.ts";
import { EntryList } from "./EntryList.tsx";
import { InlineSettingsPanel, LockedSetting, useInlineSettings, type InlineSettings } from "./InlineSetting.tsx";

const KEY = "MEMRAIN_CONNECTOR_PRIVATE_SENDERS";
/** The most a setting can hold (core/settings-write.ts). */
const MAX_CHARS = 4096;

/** The brain's private senders, for every mail account. */
export function PrivateSendersCard() {
  const settings = useInlineSettings();
  return (
    <InlineSettingsPanel
      id="private-senders"
      title="Private mail"
      help="Mail with the people you list here is saved and you can search it, but no AI feature reads it. The list counts for every mail account."
      settings={settings}
      keys={[KEY]}
      empty="This server has no such setting."
    >
      {() => {
        const s = settings.row(KEY);
        return s && <SendersForm s={s} settings={settings} />;
      }}
    </InlineSettingsPanel>
  );
}

function SendersForm({ s, settings }: { s: SettingView; settings: InlineSettings }) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const saved = savedSenders(textValue(s));
  // What is typed stays when the save is refused because somebody else changed the list meanwhile.
  const [text, setText] = useState(saved.join("\n"));
  const [wrong, setWrong] = useState<string | null>(null);
  const locked = editMode(s) === "none";
  const entries = listEntries(text);
  const value = entries.map((e) => e.value).join(", ");
  const tooLong = value.length > MAX_CHARS ? "The list is too long. An entry like @example.com covers everyone there." : null;

  const save = async () => {
    const bad = entries.find((e) => !isSender(e.value));
    if (bad) {
      setWrong(notASender(bad.value));
      box.current?.focus();
      box.current?.setSelectionRange(bad.start, bad.end);
      return;
    }
    await settings.save(s, value === "" ? null : value, "Private senders saved.");
  };

  return (
    <form className="measure-md" aria-busy={settings.busy} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <EntryList
        id={id}
        boxRef={box}
        label="Private senders"
        about="private senders"
        help="It counts for mail that arrives or changes after you save and restart. To mark the mail already here, whoever runs the server uses the command memrain connectors tiers."
        hint="One address or @domain per line."
        wrong={tooLong ?? wrong}
        rows={4}
        value={text}
        readOnly={settings.busy || locked}
        onChange={(v) => { setText(v); setWrong(null); }}
      />
      {locked
        ? <LockedSetting s={s} />
        : <button type="submit" className="btn btn-primary btn-sm" disabled={settings.busy || tooLong !== null || value === saved.join(", ")}>{settings.busy ? "Saving…" : "Save"}</button>}
    </form>
  );
}
