/**
 * Per-device unseen lead tracking and active Page tab state, stored in localStorage.
 *
 * Each device keeps its own seen state independently (never shared across devices):
 * - On the first lead-list load on a device, all existing leads are baselined as seen so
 *   upgrading or adding a new phone does not flood the tabs with historical unseen counts.
 * - Every new lead arriving after that counts as unseen until it is opened (or marked seen).
 */

import type { LeadSummary, PageInfo } from "./types";

const SEEN_KEY = "meta-leads.seen.v1";
const TAB_KEY = "meta-leads.tab.v1";
const MAX_STORED_IDS = 5000;

export const ALL_TAB = "all";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface SeenRecord {
  initialized: boolean;
  ids: string[];
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function readSeen(storage: StorageLike | null): SeenRecord {
  if (!storage) return { initialized: false, ids: [] };
  try {
    const raw = storage.getItem(SEEN_KEY);
    if (!raw) return { initialized: false, ids: [] };
    const parsed = JSON.parse(raw) as Partial<SeenRecord>;
    const ids = Array.isArray(parsed.ids) ? parsed.ids.filter((x): x is string => typeof x === "string") : [];
    return { initialized: Boolean(parsed.initialized), ids };
  } catch {
    return { initialized: false, ids: [] };
  }
}

function writeSeen(storage: StorageLike | null, record: SeenRecord): void {
  if (!storage) return;
  try {
    storage.setItem(SEEN_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Loads the device's seen-lead set for the current list of leads.
 * On first run on a device (`!initialized`), marks all currently present leads as seen.
 */
export function syncSeenWithLeads(leads: LeadSummary[], storage: StorageLike | null = defaultStorage()): Set<string> {
  const rec = readSeen(storage);
  const set = new Set(rec.ids);
  if (!rec.initialized) {
    for (const l of leads) set.add(l.id);
    writeSeen(storage, { initialized: true, ids: [...set] });
    return set;
  }
  if (set.size > MAX_STORED_IDS) {
    const active = new Set(leads.map((l) => l.id));
    const pruned = [...set].filter((id) => active.has(id));
    writeSeen(storage, { initialized: true, ids: pruned });
    return new Set(pruned);
  }
  return set;
}

/** Marks one or more lead ids as seen on this device. */
export function markLeadsSeen(ids: Iterable<string>, storage: StorageLike | null = defaultStorage()): Set<string> {
  const rec = readSeen(storage);
  const set = new Set(rec.ids);
  let changed = false;
  for (const id of ids) {
    if (!set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (changed) {
    writeSeen(storage, { initialized: rec.initialized, ids: [...set] });
  }
  return set;
}

/** Filters leads for the active tab. Legacy leads with no page_id fall under the first Page. */
export function filterLeadsForTab(leads: LeadSummary[], tab: string, pages: PageInfo[]): LeadSummary[] {
  if (pages.length <= 1 || tab === ALL_TAB) return leads;
  const firstId = pages[0]?.id;
  return leads.filter((l) => (l.page_id ? l.page_id === tab : tab === firstId));
}

/** Computes unseen lead counts for `"all"` and every configured Page. */
export function unseenCountsByTab(
  leads: LeadSummary[],
  pages: PageInfo[],
  seen: ReadonlySet<string>,
): Record<string, number> {
  const counts: Record<string, number> = { [ALL_TAB]: 0 };
  for (const p of pages) counts[p.id] = 0;
  const firstId = pages[0]?.id;
  for (const l of leads) {
    if (seen.has(l.id)) continue;
    counts[ALL_TAB] = (counts[ALL_TAB] ?? 0) + 1;
    const pid = l.page_id || firstId;
    if (pid && pid in counts) {
      counts[pid] = (counts[pid] ?? 0) + 1;
    }
  }
  return counts;
}

/** Resolves the active tab from URL param, saved device preference, or default (`"all"`). */
export function resolveActiveTab(
  requested: string | null | undefined,
  pages: PageInfo[],
  storage: StorageLike | null = defaultStorage(),
): string {
  if (pages.length <= 1) return ALL_TAB;
  const valid = new Set<string>([ALL_TAB, ...pages.map((p) => p.id)]);
  if (requested && valid.has(requested)) return requested;
  try {
    const saved = storage?.getItem(TAB_KEY);
    if (saved && valid.has(saved)) return saved;
  } catch {
    // Ignore storage read errors.
  }
  return ALL_TAB;
}

export function saveActiveTab(tab: string, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(TAB_KEY, tab);
  } catch {
    // Ignore storage write errors.
  }
}
