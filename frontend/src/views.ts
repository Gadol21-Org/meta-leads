import { bidi, esc, fmtDate, linkify, platformBadge, relTime } from "./format";
import { ALL_TAB } from "./seen";
import { t } from "./strings";
import type { AppConfig, Lead, LeadSummary, PageInfo } from "./types";

/** A visible back button. It steps back through the app's own history when there is some (so the
 * phone's back gesture and this button agree), and goes to the list otherwise. */
export function backLink(href = "/"): string {
  return `<a href="${esc(href)}" data-link data-back class="back"><span class="arrow" aria-hidden="true">←</span> ${t.nav.backToLeads}</a>`;
}

function pageNameFor(pageId: string | null | undefined, pages: PageInfo[]): string | undefined {
  if (!pages.length) return undefined;
  const match = pageId ? pages.find((p) => p.id === pageId) : pages[0];
  return match?.name ?? pageId ?? undefined;
}

/** Sticky per-Page tabs (plus combined "All" tab) with per-device unseen counts. */
export function pageTabsView(
  pages: PageInfo[],
  activeTab: string,
  unseenCounts: Record<string, number>,
  basePath: "/" | "/stats",
  days?: number,
): string {
  if (pages.length <= 1) return "";
  const tabs: { id: string; label: string }[] = [
    { id: ALL_TAB, label: t.nav.allPages },
    ...pages.map((p) => ({ id: p.id, label: p.name })),
  ];
  const hrefFor = (tabId: string): string => {
    const params = new URLSearchParams();
    params.set("page", tabId);
    if (basePath === "/stats" && days) params.set("days", String(days));
    return `${basePath}?${params.toString()}`;
  };
  return `<div class="page-tabs-inner">${tabs
    .map((tb) => {
      const count = unseenCounts[tb.id] ?? 0;
      const active = activeTab === tb.id;
      const badge = count > 0 ? `<span class="unseen-badge">${count}</span>` : "";
      return `<a href="${esc(hrefFor(tb.id))}" data-link data-replace class="page-tab${active ? " active" : ""}" role="tab" aria-selected="${active ? "true" : "false"}">${bidi(tb.label)}${badge}</a>`;
    })
    .join("")}</div>`;
}

export interface ListViewOptions {
  activeTab?: string;
  seen?: ReadonlySet<string>;
}

export function listView(leads: LeadSummary[], config: AppConfig, options: ListViewOptions = {}): string {
  const banner = config.metaConfigured
    ? ""
    : `<p class="banner">${t.list.noToken}</p>`;
  const pages = config.pages ?? [];
  const activeTab = options.activeTab ?? ALL_TAB;
  const multiPage = pages.length > 1;
  if (!leads.length) {
    const msg = multiPage && activeTab !== ALL_TAB ? t.list.emptyPage : t.list.empty;
    return `${banner}<p class="empty">${msg}</p>`;
  }
  const showPagePill = multiPage && activeTab === ALL_TAB;
  const rows = leads
    .map((l) => {
      const unseen = options.seen ? !options.seen.has(l.id) : false;
      const pName = showPagePill ? pageNameFor(l.page_id, pages) : undefined;
      return `
      <li><a href="/leads/${encodeURIComponent(l.id)}" data-link class="lead-row${unseen ? " unseen" : ""}">
        <div>
          <div class="lead-name">${unseen ? '<span class="unseen-dot" aria-hidden="true"></span>' : ""}${bidi(l.title)}</div>
          <div class="muted small">${bidi([l.form_name, l.campaign_name].filter(Boolean).join(" · ") || l.id)}</div>
          ${pName ? `<span class="page-pill">${bidi(pName)}</span>` : ""}
        </div>
        <div class="date muted small">${bidi(relTime(l.created_time))}${platformBadge(l.platform)}</div>
      </a></li>`;
    })
    .join("");
  return `${banner}<ul class="lead-list">${rows}</ul>`;
}

export function leadView(lead: Lead, pages: PageInfo[] = []): string {
  const multiPage = pages.length > 1;
  const pName = multiPage ? pageNameFor(lead.page_id, pages) : undefined;
  const backHref = multiPage && lead.page_id ? `/?page=${encodeURIComponent(lead.page_id)}` : "/";
  const adRows: [string, string | undefined][] = [
    ...(pName ? ([[t.lead.page, pName]] as [string, string | undefined][]) : []),
    [t.lead.received, fmtDate(lead.created_time)],
    [t.lead.form, lead.form_name ?? lead.form_id],
    [t.lead.campaign, lead.campaign_name ?? undefined],
    [t.lead.adSet, lead.adset_name],
    [t.lead.ad, lead.ad_name ?? lead.ad_id],
    [t.lead.organic, lead.is_organic === undefined ? undefined : lead.is_organic ? t.lead.yes : t.lead.no],
    [t.lead.partner, lead.partner_name],
    [t.lead.leadId, lead.id],
  ];
  const disclaimers = (lead.disclaimers ?? []).map((d) => [d.key, d.checked ? t.lead.checked : t.lead.notChecked] as const);
  return `
    ${backLink(backHref)}
    <section class="card">
      <h1>${bidi(lead.title)} ${platformBadge(lead.platform)}</h1>
      ${lead.fetch_error ? `<p class="banner">${esc(lead.fetch_error)} <button class="link" id="refresh-btn">${t.lead.retry}</button></p>` : ""}
      <dl class="fields">
        ${lead.fields
          .map((f) => `<dt>${bidi(f.label)}</dt><dd>${linkify(f.name, f.value) || '<span class="muted">—</span>'}</dd>`)
          .join("")}
        ${disclaimers.map(([k, v]) => `<dt>${bidi(k)}</dt><dd>${bidi(v ?? "")}</dd>`).join("")}
      </dl>
    </section>
    <section class="card">
      <h2>${t.lead.adDetails}</h2>
      <dl class="fields">${adRows
        .filter(([, v]) => v)
        .map(([k, v]) => `<dt>${bidi(k)}</dt><dd>${bidi(v ?? "")}</dd>`)
        .join("")}</dl>
    </section>`;
}
