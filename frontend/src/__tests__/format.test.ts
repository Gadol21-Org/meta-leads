import { describe, expect, it } from "vitest";
import { esc, importSummary, platformBadge, platformInfo, linkify, relTime, urlBase64ToUint8Array } from "../format";
import { leadView, listView, pageTabsView } from "../views";
import { isWorkerMessage, type Lead, type PageInfo } from "../types";

describe("format", () => {
  it("escapes html", () => {
    expect(esc(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
  });

  it("links email, phone and urls only when they look right", () => {
    expect(linkify("email", "a@b.co")).toContain('href="mailto:a@b.co"');
    expect(linkify("phone_number", "+972 50-123-4567")).toContain('href="tel:+972501234567"');
    expect(linkify("phone_number", "+972 50-123-4567")).toContain("wa.me/972501234567");
    expect(linkify("website", "https://x.example/a")).toContain('target="_blank"');
    expect(linkify("email", "not an email")).toBe("<bdi>not an email</bdi>");
    expect(linkify("note", "<script>")).toBe("<bdi>&lt;script&gt;</bdi>");
  });

  it("formats relative times", () => {
    const now = Date.parse("2026-11-02T12:00:00Z");
    expect(relTime("2026-11-02T11:59:50Z", now)).toBe("הרגע");
    expect(relTime("2026-11-02T11:30:00Z", now)).toBe("לפני 30 דק׳");
    expect(relTime("2026-11-02T09:00:00Z", now)).toBe("לפני 3 שע׳");
    expect(relTime("garbage", now)).toBe("");
  });

  it("recognises worker messages", () => {
    expect(isWorkerMessage({ type: "open", url: "/leads/1" })).toBe(true);
    expect(isWorkerMessage({ type: "new-lead" })).toBe(true);
    expect(isWorkerMessage({ type: "open" })).toBe(false);
    expect(isWorkerMessage(null)).toBe(false);
    expect(isWorkerMessage("open")).toBe(false);
  });

  it("decodes the VAPID public key", () => {
    expect(Array.from(urlBase64ToUint8Array("AQID"))).toEqual([1, 2, 3]);
  });
});

describe("views", () => {
  const lead: Lead = {
    id: "111",
    title: "Dana <b>Levi</b>",
    created_time: "2026-11-02T08:30:00Z",
    fields: [{ name: "email", label: "Email", value: "dana@example.com" }],
    campaign_name: "Autumn promo",
    platform: "ig",
    is_organic: false,
    source: "webhook",
    received_at: "2026-11-02T08:30:01Z",
  };

  it("shows every field and escapes the title", () => {
    const html = leadView(lead);
    expect(html).toContain("dana@example.com");
    expect(html).toContain("Autumn promo");
    expect(html).toContain("badge instagram");
    expect(html).not.toContain("<b>Levi</b>");
  });

  it("shows disclaimer answers", () => {
    const html = leadView({ ...lead, disclaimers: [{ key: "terms", checked: true }, { key: "ads", checked: false }] });
    expect(html).toContain("סומן");
    expect(html).toContain("לא סומן");
  });

  it("offers a retry when the Graph lookup failed", () => {
    expect(leadView({ ...lead, fetch_error: "boom" })).toContain('id="refresh-btn"');
  });

  it("links list rows to the lead page", () => {
    const html = listView([lead], { metaConfigured: true, pushEnabled: true, vapidPublicKey: "k", pages: [] });
    expect(html).toContain('href="/leads/111"');
    expect(listView([], { metaConfigured: false, pushEnabled: false, vapidPublicKey: null, pages: [] })).toContain(
      "אסימון העמוד של Meta",
    );
  });

  it("renders multi-page tabs with unseen counts and hides zero badges", () => {
    const pages: PageInfo[] = [
      { id: "p1", name: "Clinic" },
      { id: "p2", name: "Gym" },
    ];
    expect(pageTabsView([pages[0]!], "all", { all: 2, p1: 2 }, "/")).toBe("");
    const tabs = pageTabsView(pages, "p2", { all: 3, p1: 0, p2: 3 }, "/");
    expect(tabs).toContain("הכול");
    expect(tabs).toContain("Clinic");
    expect(tabs).toContain("Gym");
    expect(tabs).toContain('<span class="unseen-badge">3</span>');
    expect(tabs).not.toContain('<span class="unseen-badge">0</span>');
    expect(tabs).toContain('href="/?page=p2"');
  });

  it("shows unseen dot, combined-view page pill, and page name on lead detail", () => {
    const pages: PageInfo[] = [
      { id: "p1", name: "Clinic" },
      { id: "p2", name: "Gym" },
    ];
    const p2Lead: Lead = { ...lead, page_id: "p2" };
    const listHtml = listView(
      [p2Lead],
      { metaConfigured: true, pushEnabled: true, vapidPublicKey: "k", pages },
      { activeTab: "all", seen: new Set() },
    );
    expect(listHtml).toContain("unseen-dot");
    expect(listHtml).toContain('class="page-pill"');
    expect(listHtml).toContain("Gym");

    const seenListHtml = listView(
      [p2Lead],
      { metaConfigured: true, pushEnabled: true, vapidPublicKey: "k", pages },
      { activeTab: "p2", seen: new Set(["111"]) },
    );
    expect(seenListHtml).not.toContain("unseen-dot");
    expect(seenListHtml).not.toContain('class="page-pill"');

    const detailHtml = leadView(p2Lead, pages);
    expect(detailHtml).toContain("עמוד");
    expect(detailHtml).toContain("Gym");
    expect(detailHtml).toContain('href="/?page=p2"');
  });
});

describe("importSummary", () => {
  it("reports changes and warns about what could not be checked", () => {
    expect(importSummary({ added: 1, refreshed: 4, removed: 2, skipped_forms: 0, unverified: 0 })).toBe(
      "סונכרן עם Meta: ליד אחד נוספו, 2 לידים הוסרו.",
    );
    expect(importSummary({ added: 0, refreshed: 4, removed: 0, skipped_forms: 0, unverified: 0 })).toBe("הכול מעודכן מול Meta.");
    const text = importSummary({ added: 0, refreshed: 0, removed: 0, skipped_forms: 2, unverified: 1 });
    expect(text).toContain("2 טפסים");
    expect(text).toContain("ליד אחד, והם נשמרו");
  });
});

describe("platform badge", () => {
  it("names Instagram and Facebook from Meta's short codes", () => {
    expect(platformInfo("ig")).toEqual({ kind: "instagram", label: "Instagram" });
    expect(platformInfo("FB")).toEqual({ kind: "facebook", label: "Facebook" });
    expect(platformInfo("an")).toEqual({ kind: "other", label: "An" });
  });

  it("shows no badge when Meta did not say", () => {
    expect(platformInfo(undefined)).toBeUndefined();
    expect(platformBadge("")).toBe("");
    expect(platformBadge("ig")).toContain("badge instagram");
  });
});
