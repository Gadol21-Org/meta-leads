import "./style.css";
import * as api from "./api";
import * as push from "./push";
import {
  ALL_TAB,
  filterLeadsForTab,
  markLeadsSeen,
  resolveActiveTab,
  saveActiveTab,
  syncSeenWithLeads,
  unseenCountsByTab,
} from "./seen";
import { computeStats, parseRange } from "./stats";
import { statsView } from "./stats-view";
import { leadView, listView, pageTabsView } from "./views";
import { esc, importSummary } from "./format";
import { enablePullToRefresh } from "./gestures";
import { t } from "./strings";
import { isWorkerMessage, type AppConfig, type LeadSummary } from "./types";

function $<T extends HTMLElement>(sel: string): T {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`missing element ${sel}`);
  return el;
}
const view = $("#view");
const menu = $("#menu");
const pageTabs = $("#page-tabs");
const statsLink = $<HTMLAnchorElement>("#stats-link");
const markSeenBtn = $<HTMLButtonElement>('[data-action="mark-seen"]');
const notifyBtn = $<HTMLButtonElement>("#notify-btn");
let config: AppConfig;
let cachedLeads: LeadSummary[] = [];
let seenSet: Set<string> = new Set();
let activeTab = ALL_TAB;

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

let toastTimer: number | undefined;

function toast(msg: string, ms = 3000): void {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}

// ---------- routing ----------

/** Pages the app opened itself carry `{ app: true }`, so "back" knows there is app history to return to. */
function navigate(url: string, replace = false): void {
  if (replace) history.replaceState(history.state, "", url);
  else history.pushState({ app: true }, "", url);
  void route();
}

const hasAppHistory = (): boolean => (history.state as { app?: boolean } | null)?.app === true;

// Tapping a bar in a stats chart shows its value in the line above the chart.
view.addEventListener("click", (e) => {
  const tip = e.target instanceof Element ? e.target.closest<SVGElement>("[data-tip]")?.dataset.tip : undefined;
  const readout = e.target instanceof Element ? e.target.closest(".card")?.querySelector(".readout") : null;
  if (tip && readout) readout.textContent = tip;
});

document.addEventListener("click", (e) => {
  const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[data-link]") : null;
  if (a && a.origin === location.origin && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    if (a.hasAttribute("data-back") && hasAppHistory()) history.back();
    else navigate(a.pathname + a.search, a.hasAttribute("data-replace"));
  }
});
// A long press on a lead row opens the browser's link menu (Android); the rows are tap targets only.
document.addEventListener("contextmenu", (e) => {
  if (e.target instanceof Element && e.target.closest(".lead-row")) e.preventDefault();
});
window.addEventListener("popstate", () => void route());

function updateChrome(leads: LeadSummary[], basePath: "/" | "/stats" | null, days?: number): void {
  const pages = config.pages ?? [];
  const multiPage = pages.length > 1;
  const counts = unseenCountsByTab(leads, pages, seenSet);
  if (multiPage && basePath) {
    pageTabs.innerHTML = pageTabsView(pages, activeTab, counts, basePath, days);
    pageTabs.hidden = false;
    document.body.classList.add("has-tabs");
  } else {
    pageTabs.innerHTML = "";
    pageTabs.hidden = true;
    document.body.classList.remove("has-tabs");
  }
  statsLink.href = multiPage ? `/stats?page=${encodeURIComponent(activeTab)}` : "/stats";
  const currentUnseen = multiPage ? (counts[activeTab] ?? 0) : (counts[ALL_TAB] ?? 0);
  markSeenBtn.hidden = currentUnseen === 0;
}

/** Shows the current page. `quiet` (a pull to refresh or a resume) keeps what is on screen
 * while loading and, on failure, keeps it and says so. Resolves to false on failure. */
async function route(quiet = false): Promise<boolean> {
  menu.hidden = true;
  const leadId = location.pathname.match(/^\/leads\/([^/]+)$/)?.[1];
  const params = new URLSearchParams(location.search);
  const pages = config.pages ?? [];
  try {
    if (location.pathname === "/stats") {
      cachedLeads = await api.listLeads();
      seenSet = syncSeenWithLeads(cachedLeads);
      activeTab = resolveActiveTab(params.get("page"), pages);
      saveActiveTab(activeTab);
      const days = parseRange(params.get("days"));
      updateChrome(cachedLeads, "/stats", days);
      const filtered = filterLeadsForTab(cachedLeads, activeTab, pages);
      view.innerHTML = statsView(computeStats(filtered, days), pages.length > 1 ? activeTab : undefined);
    } else if (leadId) {
      updateChrome(cachedLeads, null);
      await renderLead(decodeURIComponent(leadId), quiet);
    } else {
      cachedLeads = await api.listLeads();
      seenSet = syncSeenWithLeads(cachedLeads);
      activeTab = resolveActiveTab(params.get("page"), pages);
      saveActiveTab(activeTab);
      updateChrome(cachedLeads, "/");
      const filtered = filterLeadsForTab(cachedLeads, activeTab, pages);
      view.innerHTML = listView(filtered, config, { activeTab, seen: seenSet });
    }
    return true;
  } catch (err) {
    if (quiet) toast(errorMessage(err));
    else view.innerHTML = `<p class="empty">${esc(t.state.wrong(errorMessage(err)))}</p>`;
    return false;
  }
}

async function renderLead(id: string, quiet = false): Promise<void> {
  if (!quiet) view.innerHTML = `<p class="empty">${t.state.loading}</p>`;
  try {
    const lead = await api.getLead(id);
    seenSet = markLeadsSeen([lead.id]);
    updateChrome(cachedLeads, null);
    view.innerHTML = leadView(lead, config.pages ?? []);
    document.querySelector("#refresh-btn")?.addEventListener("click", async () => {
      await api.getLead(id, true);
      await renderLead(id);
    });
  } catch (err) {
    if (err instanceof api.ApiError && err.status === 404) {
      view.innerHTML = `<p class="empty">${t.lead.gone} <a href="/" data-link>${t.nav.backToLeads}</a></p>`;
      return;
    }
    throw err;
  }
}

// ---------- menu and notifications ----------

notifyBtn.addEventListener("click", async () => {
  try {
    if (await push.subscribe(config)) toast(t.notifications.on);
    else toast(t.notifications.notAllowed);
    await push.updateNotifyButton(notifyBtn, config);
  } catch (e) {
    toast(errorMessage(e));
  }
});

const menuBtn = $("#menu-btn");
menuBtn.addEventListener("click", () => (menu.hidden = !menu.hidden));
// While the menu is open, a tap anywhere else only closes it: it must not also activate what is underneath.
document.addEventListener(
  "click",
  (e) => {
    if (menu.hidden || !(e.target instanceof Node) || menu.contains(e.target) || menuBtn.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    menu.hidden = true;
  },
  true,
);
menu.addEventListener("click", async (e) => {
  const action = e.target instanceof HTMLElement ? e.target.dataset.action : undefined;
  if (!action) return;
  menu.hidden = true;
  try {
    if (action === "mark-seen") {
      const target = filterLeadsForTab(cachedLeads, activeTab, config.pages ?? []);
      seenSet = markLeadsSeen(target.map((l) => l.id));
      toast(t.list.markedSeen);
      await route(true);
    } else if (action === "unsubscribe") {
      toast((await push.unsubscribe()) ? t.notifications.off : t.notifications.notSubscribed);
      await push.updateNotifyButton(notifyBtn, config);
    }
  } catch (err) {
    toast(errorMessage(err));
  }
});

// The service worker tells us to navigate when a notification is tapped while
// the app is open, and when a new lead arrives.
navigator.serviceWorker?.addEventListener("message", (e: MessageEvent<unknown>) => {
  if (!isWorkerMessage(e.data)) return;
  if (e.data.type === "open") navigate(e.data.url);
  else if (location.pathname === "/" || location.pathname === "/stats") void route(true);
});

// An installed PWA is usually resumed from the background, not reloaded: look for a new version
// and re-read the data whenever it becomes visible again (throttled against bursts).
let lastLoad = Date.now();

function onResume(): void {
  if (document.visibilityState !== "visible" || !config || Date.now() - lastLoad < 5000) return;
  lastLoad = Date.now();
  void swRegistration?.update().catch(() => {});
  void route(true);
}
document.addEventListener("visibilitychange", onResume);
window.addEventListener("pageshow", (e) => e.persisted && onResume());
window.addEventListener("online", onResume);

/** Pull to refresh: show the local data at once, then sync with Meta (the server answers repeated
 * syncs within 30 seconds from the last one, so pulling often is cheap). A failure keeps what is on screen. */
async function pullRefresh(): Promise<boolean> {
  lastLoad = Date.now();
  const shown = await route(true);
  if (!config.metaConfigured) return shown;
  try {
    const syncTarget = (config.pages ?? []).length > 1 ? activeTab : undefined;
    toast(importSummary(await api.syncLeads(syncTarget)), 6000);
  } catch (err) {
    toast(t.sync.failed(errorMessage(err)), 6000);
    return false;
  }
  lastLoad = Date.now();
  return route(true);
}
enablePullToRefresh(view, pullRefresh);

// ---------- updates ----------

let swRegistration: ServiceWorkerRegistration | undefined;

/** The service worker takes over as soon as a new version installs (skipWaiting and claim); reload
 * once so the page runs the new code too. Not on the very first install, which has nothing to replace. */
function reloadOnUpdate(): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  let hadController = Boolean(sw.controller);
  let reloading = false;
  sw.addEventListener("controllerchange", () => {
    if (!hadController) {
      hadController = true; // the first install claiming this page
      return;
    }
    if (reloading || document.querySelector("dialog[open]")) return;
    reloading = true;
    location.reload();
  });
}

// ---------- boot ----------

async function boot(): Promise<void> {
  config = await api.getConfig();
  $("#menu-btn").hidden = false;
  if ("serviceWorker" in navigator) {
    reloadOnUpdate();
    // updateViaCache "none": always ask the server whether sw.js changed, so every open picks up a release.
    swRegistration = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
    void swRegistration.update().catch(() => {});
    push.updateNotifyButton(notifyBtn, config).catch(() => {});
  }
  await route();
}

boot().catch((err) => {
  view.innerHTML = `<p class="empty">${esc(t.state.couldNotStart(errorMessage(err)))}</p>`;
});
