import { describe, expect, it } from "vitest";
import {
  ALL_TAB,
  filterLeadsForTab,
  markLeadsSeen,
  resolveActiveTab,
  saveActiveTab,
  syncSeenWithLeads,
  unseenCountsByTab,
  type StorageLike,
} from "../seen";
import type { LeadSummary, PageInfo } from "../types";

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

const PAGES: PageInfo[] = [
  { id: "p1", name: "Clinic" },
  { id: "p2", name: "Gym" },
];

const lead = (id: string, page_id?: string | null): LeadSummary => ({
  id,
  title: id,
  created_time: "2026-12-12T10:00:00Z",
  page_id,
});

describe("per-device unseen lead tracking", () => {
  it("baselines existing leads as seen on first load on a device, then tracks new leads independently", () => {
    const phoneA = memoryStorage();
    const phoneB = memoryStorage();

    // Existing leads before this device first opened the app.
    const initial = [lead("1", "p1"), lead("2", "p2")];
    const seenA0 = syncSeenWithLeads(initial, phoneA);
    expect(unseenCountsByTab(initial, PAGES, seenA0)).toEqual({ all: 0, p1: 0, p2: 0 });

    // Two new leads arrive: one on p1, one on p2.
    const afterArrival = [lead("3", "p1"), lead("4", "p2"), ...initial];
    const seenA1 = syncSeenWithLeads(afterArrival, phoneA);
    expect(unseenCountsByTab(afterArrival, PAGES, seenA1)).toEqual({ all: 2, p1: 1, p2: 1 });

    // Phone A opens lead 3 -> unseen count drops on Phone A only.
    const seenA2 = markLeadsSeen(["3"], phoneA);
    expect(unseenCountsByTab(afterArrival, PAGES, seenA2)).toEqual({ all: 1, p1: 0, p2: 1 });

    // Phone B first opens later -> baselines what already existed, then sees lead 5 arrive.
    const seenB0 = syncSeenWithLeads(afterArrival, phoneB);
    expect(unseenCountsByTab(afterArrival, PAGES, seenB0)).toEqual({ all: 0, p1: 0, p2: 0 });

    const withFive = [lead("5", "p2"), ...afterArrival];
    expect(unseenCountsByTab(withFive, PAGES, syncSeenWithLeads(withFive, phoneA))).toEqual({
      all: 2,
      p1: 0,
      p2: 2,
    });
    expect(unseenCountsByTab(withFive, PAGES, syncSeenWithLeads(withFive, phoneB))).toEqual({
      all: 1,
      p1: 0,
      p2: 1,
    });
  });

  it("opening a single lead from a push notification before first list visit still baselines old leads", () => {
    const store = memoryStorage();
    markLeadsSeen(["99"], store);
    const list = [lead("99", "p2"), lead("1", "p1"), lead("2", "p1")];
    const seen = syncSeenWithLeads(list, store);
    expect(unseenCountsByTab(list, PAGES, seen)).toEqual({ all: 0, p1: 0, p2: 0 });
  });

  it("filters leads by tab and puts legacy leads without page_id under the first Page", () => {
    const list = [lead("1", "p1"), lead("2", "p2"), lead("legacy", null)];
    expect(filterLeadsForTab(list, ALL_TAB, PAGES).map((l) => l.id)).toEqual(["1", "2", "legacy"]);
    expect(filterLeadsForTab(list, "p1", PAGES).map((l) => l.id)).toEqual(["1", "legacy"]);
    expect(filterLeadsForTab(list, "p2", PAGES).map((l) => l.id)).toEqual(["2"]);
  });

  it("remembers the last chosen tab per device and validates against configured pages", () => {
    const store = memoryStorage();
    expect(resolveActiveTab(null, PAGES, store)).toBe(ALL_TAB);
    saveActiveTab("p2", store);
    expect(resolveActiveTab(null, PAGES, store)).toBe("p2");
    expect(resolveActiveTab("p1", PAGES, store)).toBe("p1");
    expect(resolveActiveTab("removed-page", PAGES, store)).toBe("p2");
    expect(resolveActiveTab("p2", [PAGES[0]!], store)).toBe(ALL_TAB);
  });
});
