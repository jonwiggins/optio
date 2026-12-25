import { describe, expect, it } from "vitest";
import {
  folderLabel,
  folderNames,
  groupByDay,
  isInFolder,
  sessionDay,
  sessionTime,
} from "./machine-session-groups";

describe("sessionDay", () => {
  // A Thursday, in the viewer's own time zone.
  const now = new Date(2026, 11, 24, 9, 30);
  const at = (day: number, hour = 12) => new Date(2026, 11, day, hour).toISOString();

  it("goes by calendar days, not hours", () => {
    expect(sessionDay(at(24, 0), now)).toBe("Today");
    expect(sessionDay(at(23, 23), now)).toBe("Yesterday");
    expect(sessionDay(at(22), now)).toBe("This week");
    expect(sessionDay(at(21, 0), now)).toBe("This week");
    expect(sessionDay(at(20, 23), now)).toBe("Earlier");
    // On a Monday nothing is left of "this week" but today.
    expect(sessionDay(at(19), new Date(2026, 11, 21, 9))).toBe("Earlier");
  });

  it("groups in order and leaves out empty headings", () => {
    const rows = [24, 24, 22, 3].map((d) => ({ lastActivityAt: at(d, 8) }));
    expect(groupByDay(rows, now).map((g) => [g.day, g.sessions.length])).toEqual([
      ["Today", 2],
      ["This week", 1],
      ["Earlier", 1],
    ]);
  });
});

describe("sessionTime", () => {
  it("says how long ago for today, else the date, with the year when it isn't this one", () => {
    const now = new Date();
    expect(sessionTime(now.toISOString(), now)).toBe("just now");
    const fixed = new Date(2026, 11, 24, 9);
    expect(sessionTime(new Date(2026, 11, 23, 22).toISOString(), fixed)).toBe("Dec 23");
    expect(sessionTime(new Date(2026, 11, 15).toISOString(), fixed)).toBe("Dec 15");
    expect(sessionTime(new Date(2025, 11, 15).toISOString(), fixed)).toBe("Dec 15, 2025");
  });
});

describe("folders", () => {
  it("names a folder by its last part, and by more of it where two share one", () => {
    const names = folderNames(["/home/dev/app", "/srv/web", "/home/me/web"]);
    expect([...names.values()]).toEqual(["app", "srv/web", "me/web"]);
    expect(folderLabel("/home/dev/app", names)).toBe("app");
    expect(folderLabel("/home/me/web/ui/src", names)).toBe("me/web/ui/src");
    expect(folderLabel("/elsewhere/thing", names)).toBe("thing");
    expect(folderLabel("/etc", folderNames(["/"]))).toBe("/etc");
  });

  it("prefers the nearest shared folder, and doesn't take a look-alike for one", () => {
    const names = folderNames(["/w", "/w/app"]);
    expect(folderLabel("/w/app/x", names)).toBe("app/x");
    expect(isInFolder("/w/app-old", "/w/app")).toBe(false);
    expect(isInFolder("/w/app", "/w/app")).toBe(true);
  });
});
