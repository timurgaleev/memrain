import { cardsApi } from "../api-cards.ts";
import { Publications, type PublicationCalls } from "../components/Publications.tsx";
import { SettingSource } from "../components/SettingSource.tsx";
import { ApiError } from "../lib/passkey-fetch.ts";
import { CeremonyError, failureCode, withReauth } from "../lib/passkey-ceremony.ts";
import { passkeyErrorCopy } from "../lib/passkey.ts";

function failureText(e: unknown): string {
  if (e instanceof CeremonyError || (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown"))) return passkeyErrorCopy(failureCode(e));
  if (e instanceof ApiError && typeof e.body["message"] === "string") return e.body["message"];
  return "That did not work. Try again in a moment.";
}

const CALLS: PublicationCalls = {
  load: cardsApi.works,
  test: cardsApi.testFeed,
  edit: (change, expectedRevision) => withReauth(() => cardsApi.editFeeds(change, expectedRevision)),
  sync: cardsApi.syncWorks,
  addOne: cardsApi.addWork,
  list: cardsApi.listWorks,
  renew: cardsApi.renewWork,
  fullTexts: cardsApi.fullTexts,
  errorText: failureText,
};

/** Your publications, with the panel's calls. */
export function PublicationsCard() {
  return <Publications calls={CALLS} aside={(d) => <SettingSource s={d?.setting ?? null} value={d?.setting ? `${d.feeds.length} of ${d.max} feeds` : undefined} />} />;
}
