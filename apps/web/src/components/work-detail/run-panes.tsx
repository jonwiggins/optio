import type { ReactNode } from "react";
import { SplitPane } from "../split-pane";

/** Keep the session mounted while inspecting details, including on phones.
 * Reuse the width people already chose on the task page. */
export function RunPanes({ session, details }: { session: ReactNode; details: ReactNode }) {
  return (
    <SplitPane
      leftLabel="Session"
      rightLabel="Details"
      defaultLeftPct={70}
      storageKey="optio-task-detail-split"
      left={session}
      right={details}
    />
  );
}
