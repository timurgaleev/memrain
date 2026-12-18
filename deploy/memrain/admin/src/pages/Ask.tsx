import { ChatView, type AskFix } from "../chat/ChatView.tsx";
import { TurnOnSetting } from "../components/TurnOnSetting.tsx";

// The owner's fixes for an Ask that cannot answer, through the owner's settings path.
const fix: AskFix = (need) => need === "chat"
  ? <TurnOnSetting settingKey="MEMRAIN_CHAT" label="Turn on Ask" />
  : (
    <div className="inline-actions">
      <TurnOnSetting settingKey="MEMRAIN_DAILY_BUDGET_USD" value="1.00" label="Set a limit of $1.00 a day" />
      <a href="#autonomy">Choose another amount</a>
    </div>
  );

/** Ask the brain a question; the route parameter is the open conversation. */
export function AskPage({ threadId }: { threadId: string | null }) {
  return <ChatView threadId={threadId} fix={fix} />;
}
