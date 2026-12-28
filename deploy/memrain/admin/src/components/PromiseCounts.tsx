import { useAsync } from "../hooks.ts";
import { expectOk, passkeyFetch } from "../lib/passkey-fetch.ts";
import { fmtInt } from "../lib/format.ts";
import { InfoTip } from "./InfoTip.tsx";

interface Counts { days: number; read: number; left_out: number; reasons: Array<{ reason: string; count: number }> }

const REASON: Record<string, string> = {
  invented: "the words were not in the text",
  misattributed: "said by someone else, retold, or not yours to decide",
  transactional: "automated mail",
  language_unchecked: "in a language that could not be checked",
  not_firm: "not a firm promise",
};

const things = (n: number, one: string, many: string) => `${fmtInt(n)} ${n === 1 ? one : many}`;

/** How much the promises extractor read and left out lately; nothing while it read nothing. */
export function PromiseCounts({ path }: { path: string }) {
  const { data } = useAsync(async (signal) => expectOk(await passkeyFetch<Counts>(path, { signal })), [path]);
  if (!data || !(data.read > 0)) return null;
  return (
    <p className="muted small">
      In the last {data.days} days: read {things(data.read, "conversation or mail thread", "conversations and mail threads")},
      {" "}left out {things(data.left_out, "promise", "promises")}
      {data.reasons.length > 0 && (
        <> <InfoTip label="promises left out">
          {data.reasons.map((r) => `${REASON[r.reason] ?? "another reason"}: ${fmtInt(r.count)}`).join("; ")}.
        </InfoTip></>
      )}
    </p>
  );
}
