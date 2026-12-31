import { api } from "../api.ts";
import { PageIntro } from "../components/PageIntro.tsx";
import { DigestItemCard, digestItemRef } from "../components/DigestItemCard.tsx";

/** #digest/item/<ref>: one item of the owner's morning digest, opened from Slack, Teams, Google Chat or email. */
export function DigestItemPage({ param }: { param: string | null }) {
  const ref = digestItemRef(param);
  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">Morning digest</h1>
          <PageIntro>An item from your morning digest. Mark it done, say there is no need, or put it off; Undo puts it back.</PageIntro>
        </div>
      </div>
      {/* Keyed: the buttons of the item just left must not act while the next one loads. */}
      <DigestItemCard key={ref} refId={ref} load={api.digestItem} act={api.actOnDigestItem} />
    </>
  );
}
