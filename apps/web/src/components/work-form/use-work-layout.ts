import { useEffect, useState } from "react";

export type WorkLayout = "standard" | "compact";

/** Per account on this browser. An auth-disabled install has one local preference. */
export function useWorkLayout(userId: string | null, authDisabled: boolean) {
  const account = authDisabled ? "local" : userId && `user.${userId}`;
  const key = account ? `optio.newWork.layout.${account}` : null;
  const [choice, setChoice] = useState<{ key: string | null; layout: WorkLayout }>();

  useEffect(() => {
    if (!key) return;
    try {
      const layout = localStorage.getItem(key) === "compact" ? "compact" : "standard";
      setChoice({ key, layout });
    } catch {
      // Storage may be blocked. A choice can still last for this form.
    }
  }, [key]);

  const setLayout = (layout: WorkLayout) => {
    setChoice({ key, layout });
    if (!key) return;
    try {
      localStorage.setItem(key, layout);
    } catch {
      // Keep the in-memory choice.
    }
  };

  return { layout: choice?.key === key ? choice.layout : "standard", setLayout };
}
