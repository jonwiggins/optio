import { createContext } from "react";

// SplitPane owns visibility so opening another shell can reveal it without
// remounting the conversation. Its view picker belongs in the session header.
export const PaneControls = createContext<HTMLDivElement | null | undefined>(undefined);
