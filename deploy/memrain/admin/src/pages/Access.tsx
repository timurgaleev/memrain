import { useCallback, useMemo, useState } from "react";
import { accessApi } from "../api-access.ts";
import { collectionsApi, type CollectionsOverview } from "../api-collections.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { accessErrorText, type SharingView } from "../lib/access.ts";
import { accessNames, nameOf } from "../lib/collections.ts";
import { SourceFlagsPanel } from "./AccessSourceFlags.tsx";

type Flash = { ok: boolean; message: string };

/**
 * One change at a time: it runs behind a passkey step-up when the server asks
 * for one, and leaves one line saying what happened.
 */
function useAccessAction(after: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<Flash | null>(null);

  const run = useCallback(async <T,>(key: string, fn: () => Promise<T>, done: (r: T) => string): Promise<T | null> => {
    setBusy(key);
    setFlash(null);
    try {
      const r = await withReauth(fn);
      setFlash({ ok: true, message: done(r) });
      return r;
    } catch (e) {
      setFlash({ ok: false, message: accessErrorText(e) });
      return null;
    } finally {
      setBusy(null);
      after();
    }
  }, [after]);

  return { busy, flash, setFlash, run };
}

export type AccessRun = ReturnType<typeof useAccessAction>["run"];

export function AccessPage() {
  const sharing = useAsync<SharingView>(() => accessApi.sharing(), []);
  const overview = useAsync<CollectionsOverview>(() => collectionsApi.overview(), []);
  const reload = useCallback(() => { sharing.reload(); overview.reload(); }, [sharing.reload, overview.reload]);
  const names = useMemo(() => accessNames(overview.data), [overview.data]);
  const { busy, flash, setFlash, run } = useAccessAction(reload);

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">Rules</h1>
          <PageIntro>
            Finer limits than <a href="#collections">Who can read what</a>: keep one source to yourself, or stop a warning about it. You may need none.
          </PageIntro>
        </div>
      </div>

      {flash && (
        <div className={flash.ok ? "notice" : "warning-bar"} role={flash.ok ? "status" : "alert"}>
          {flash.message}
          <button className="btn-link flash-dismiss" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}

      <Section state={sharing}>
        {(s) => <SourceFlagsPanel sharing={s} overview={overview} nameOf={(id) => nameOf(names, "source", id)} busy={busy !== null} run={run} />}
      </Section>
    </>
  );
}
