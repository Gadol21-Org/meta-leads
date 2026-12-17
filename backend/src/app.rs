use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};

use crate::{
    assets,
    config::Config,
    meta::{self, Graph, LeadgenEvent, WebhookPayload},
    push::{Payload, Pusher},
    reconcile,
    store::{Lead, LeadSource, Store, Subscription},
};

/// What happened when the app tried to subscribe itself to a Page's `leadgen` field.
#[derive(Debug, PartialEq, Eq)]
pub enum SubscribeOutcome {
    /// Nothing to do: no Page id or no page token is configured.
    Skipped,
    Subscribed,
    Failed(String),
}

struct PageRuntime {
    id: String,
    /// Display name from config, or fetched from Meta at startup; falls back to `id`.
    name: RwLock<Option<String>>,
    graph: Graph,
}

impl PageRuntime {
    async fn display_name(&self) -> String {
        self.name
            .read()
            .await
            .clone()
            .unwrap_or_else(|| self.id.clone())
    }
}

pub struct AppState {
    pub config: Config,
    pub store: Store,
    pages: Vec<PageRuntime>,
    pub pusher: Pusher,
    /// Lead ids being processed right now, so a Meta retry can't notify twice.
    in_flight: Mutex<HashSet<String>>,
    /// Per-page timestamp and report of the last successful sync. Holding this lock for the whole
    /// sync serialises syncs from several devices; see `SYNC_MIN_INTERVAL`.
    last_sync: Mutex<HashMap<String, (std::time::Instant, reconcile::Report)>>,
}

/// A sync asked for within this long of the previous one gets that one's result instead of
/// calling Meta again, so repeated pulls (or several phones) can't hammer the Graph API.
const SYNC_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

impl AppState {
    pub fn new(config: Config, store: Store) -> anyhow::Result<Arc<AppState>> {
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(20))
            .build()?;
        let pages = config
            .pages
            .iter()
            .map(|p| PageRuntime {
                id: p.id.clone(),
                name: RwLock::new(p.name.clone()),
                graph: Graph::new(&config.graph_base, &p.access_token, http.clone()),
            })
            .collect();
        let pusher = Pusher::new(
            &config.vapid_public_key,
            &config.vapid_private_key,
            &config.vapid_subject,
            http,
        )?;
        Ok(Arc::new(AppState {
            config,
            store,
            pages,
            pusher,
            in_flight: Mutex::new(HashSet::new()),
            last_sync: Mutex::new(HashMap::new()),
        }))
    }

    fn named_page_count(&self) -> usize {
        self.pages.iter().filter(|p| !p.id.is_empty()).count()
    }

    fn first_named_page_id(&self) -> Option<&str> {
        self.pages
            .iter()
            .find(|p| !p.id.is_empty())
            .map(|p| p.id.as_str())
    }

    fn any_graph_configured(&self) -> bool {
        self.pages.iter().any(|p| p.graph.configured())
    }

    fn page_for_id(&self, page_id: &str) -> Option<&PageRuntime> {
        if !page_id.is_empty() {
            if let Some(p) = self.pages.iter().find(|p| p.id == page_id) {
                return Some(p);
            }
        }
        // Legacy setup: a single token configured without META_PAGE_ID applies to any page.
        if self.named_page_count() == 0 {
            return self.pages.first();
        }
        None
    }

    /// Subscribes the app to every configured Page's `leadgen` field and fetches any missing
    /// Page display names from Meta. Idempotent and safe on every start; never fatal.
    pub async fn subscribe_pages(&self) -> Vec<(String, SubscribeOutcome)> {
        if self.pages.is_empty() {
            tracing::info!(
                "not subscribing to leadgen: META_PAGE_ID and META_PAGE_ACCESS_TOKEN are both needed"
            );
            return Vec::new();
        }
        let mut outcomes = Vec::with_capacity(self.pages.len());
        for page in &self.pages {
            if page.id.is_empty() || !page.graph.configured() {
                tracing::info!(
                    "not subscribing to leadgen: META_PAGE_ID and META_PAGE_ACCESS_TOKEN are both needed"
                );
                outcomes.push((page.id.clone(), SubscribeOutcome::Skipped));
                continue;
            }
            let outcome = match page.graph.subscribe_leadgen(&page.id).await {
                Ok(()) => {
                    tracing::info!("Page {}: subscribed to leadgen webhooks", page.id);
                    SubscribeOutcome::Subscribed
                }
                Err(e) => {
                    tracing::warn!(
                        "Page {}: could not subscribe to leadgen webhooks ({e}); subscribe it by hand or give the token pages_manage_metadata",
                        page.id
                    );
                    SubscribeOutcome::Failed(e.to_string())
                }
            };
            if page.name.read().await.is_none() {
                if let Some(fetched) = page.graph.fetch_page_name(&page.id).await {
                    tracing::info!("Page {}: resolved display name \"{fetched}\"", page.id);
                    *page.name.write().await = Some(fetched);
                }
            }
            outcomes.push((page.id.clone(), outcome));
        }
        outcomes
    }

    /// The lead as Meta describes it now, merged with what we already know
    /// locally (form name, how and when it first arrived).
    async fn fetch_lead(
        &self,
        graph: Option<&Graph>,
        ev: &LeadgenEvent,
        source: LeadSource,
    ) -> anyhow::Result<Lead> {
        let Some(graph) = graph.filter(|g| g.configured()) else {
            anyhow::bail!("META_PAGE_ACCESS_TOKEN לא הוגדר, ולכן זמינים רק הנתונים מה-webhook.");
        };
        let graph_lead = graph.fetch_lead(&ev.leadgen_id).await?;
        let mut lead = graph_lead.into_lead(source, ev.created_time.unwrap_or_else(Utc::now));
        lead.form_id = lead.form_id.or_else(|| ev.form_id.clone());
        Ok(lead)
    }

    /// Fetches a lead from Meta and stores it. Returns (lead, is_new).
    async fn ingest(&self, ev: &LeadgenEvent, source: LeadSource) -> anyhow::Result<(Lead, bool)> {
        let graph = self.page_for_id(&ev.page_id).map(|p| &p.graph);
        let existing = self.store.get_lead(&ev.leadgen_id).await;
        let mut lead = match self.fetch_lead(graph, ev, source).await {
            Ok(lead) => lead,
            Err(e) => {
                tracing::error!("could not fetch lead {}: {e}", ev.leadgen_id);
                // Keep the richer data we already had if a refresh fails.
                if let Some(old) = existing.filter(|l| l.fetch_error.is_none()) {
                    return Ok((old, false));
                }
                let mut bare = Lead::bare(
                    ev.leadgen_id.clone(),
                    ev.created_time.unwrap_or_else(Utc::now),
                    source,
                );
                bare.form_id = ev.form_id.clone();
                bare.ad_id = ev.ad_id.clone();
                bare.adset_id = ev.adgroup_id.clone();
                bare.fetch_error = Some(e.to_string());
                bare
            }
        };
        let old = self.store.get_lead(&ev.leadgen_id).await;
        lead.page_id = Some(ev.page_id.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                if self.named_page_count() == 1 {
                    self.first_named_page_id().map(str::to_string)
                } else {
                    None
                }
            });
        lead.form_name = old.as_ref().and_then(|l| l.form_name.clone());
        if let (None, Some(form_id), Some(g)) = (
            &lead.form_name,
            &lead.form_id,
            graph.filter(|g| g.configured()),
        ) {
            lead.form_name = g.fetch_form_name(form_id).await;
        }
        if let Some(old) = &old {
            lead.source = old.source;
            lead.received_at = old.received_at;
        }
        self.store.save_lead(lead.clone()).await?;
        Ok((lead, old.is_none()))
    }

    async fn notification_title(&self, lead: &Lead) -> String {
        if self.named_page_count() > 1 {
            if let Some(page) = lead
                .page_id
                .as_deref()
                .and_then(|pid| self.pages.iter().find(|p| p.id == pid))
            {
                let page_name = page.display_name().await;
                return format!("ליד חדש · {page_name}: {}", lead.title);
            }
        }
        format!("ליד חדש: {}", lead.title)
    }

    async fn notify_new_lead(&self, lead: &Lead) {
        let subtitle: Vec<&str> = [lead.form_name.as_deref(), lead.campaign_name.as_deref()]
            .into_iter()
            .flatten()
            .collect();
        let payload = Payload {
            title: self.notification_title(lead).await,
            body: if subtitle.is_empty() {
                "הקישו לצפייה בכל הפרטים".to_string()
            } else {
                subtitle.join(" · ")
            },
            url: format!("/leads/{}", lead.id),
            lead_id: Some(lead.id.clone()),
            tag: format!("lead-{}", lead.id),
        };
        if !self.pusher.enabled() {
            tracing::warn!(
                "lead {} not notified: VAPID keys are not configured",
                lead.id
            );
        } else if self.store.list_subscriptions().await.is_empty() {
            tracing::warn!(
                "lead {} not notified: no device has enabled notifications yet",
                lead.id
            );
        }
        let r = self.pusher.broadcast(&self.store, &payload).await;
        tracing::info!(
            "lead {} notified: {} sent, {} failed",
            lead.id,
            r.sent,
            r.failed
        );
    }

    async fn process_event(&self, ev: LeadgenEvent) {
        let id = ev.leadgen_id.clone();
        if self.named_page_count() > 0 && self.pages.iter().all(|p| p.id != ev.page_id) {
            tracing::warn!(
                "lead {id} ignored: it is for Page {} which is not configured",
                ev.page_id
            );
            return;
        }
        // Meta retries and can deliver the same lead twice; notify only once.
        if self.store.has_lead(&id).await || !self.in_flight.lock().await.insert(id.clone()) {
            tracing::info!("lead {id} ignored: already received");
            return;
        }
        match self.ingest(&ev, LeadSource::Webhook).await {
            Ok((lead, true)) => {
                tracing::info!(
                    "lead {id} stored ({}){}",
                    lead.title,
                    match &lead.fetch_error {
                        Some(e) => format!(", but its details could not be read: {e}"),
                        None => String::new(),
                    }
                );
                self.notify_new_lead(&lead).await;
            }
            Ok(_) => {}
            Err(e) => tracing::error!("failed to process lead {id}: {e}"),
        }
        self.in_flight.lock().await.remove(&id);
    }
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        // Public, but only accepts requests signed with the Meta app secret.
        .route("/webhook", get(webhook_verify).post(webhook_receive))
        // Everything below is expected to sit behind Cloudflare Access.
        .route("/api/config", get(api_config))
        .route("/api/subscriptions", post(subscribe).delete(unsubscribe))
        .route("/api/leads", get(list_leads))
        .route("/api/leads/:id", get(get_lead))
        .route("/api/sync", post(sync))
        .fallback(assets::static_handler)
        .with_state(state)
}

// ---------- responses ----------

/// Error body for every failing `/api` call.
#[derive(Serialize)]
struct ApiError {
    error: String,
}

fn fail(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(ApiError { error: msg.into() })).into_response()
}

fn server_error(e: anyhow::Error) -> Response {
    tracing::error!("{e}");
    fail(StatusCode::INTERNAL_SERVER_ERROR, "שגיאה פנימית")
}

#[derive(Serialize)]
struct PageInfo {
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigResponse {
    vapid_public_key: Option<String>,
    push_enabled: bool,
    meta_configured: bool,
    pages: Vec<PageInfo>,
}

#[derive(Serialize)]
struct LeadSummary {
    id: String,
    title: String,
    created_time: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_id: Option<String>,
    form_name: Option<String>,
    campaign_name: Option<String>,
    platform: Option<String>,
    /// The ad's name, or its id when the name is not known; for the stats page.
    ad: Option<String>,
    is_organic: Option<bool>,
}

#[derive(Serialize)]
struct LeadsResponse {
    leads: Vec<LeadSummary>,
}

#[derive(Serialize)]
struct LeadResponse {
    lead: Lead,
}

#[derive(Serialize)]
struct OkResponse {
    ok: bool,
}

// ---------- Meta webhook ----------

#[derive(Deserialize)]
struct VerifyQuery {
    #[serde(rename = "hub.mode")]
    mode: Option<String>,
    #[serde(rename = "hub.verify_token")]
    verify_token: Option<String>,
    #[serde(rename = "hub.challenge")]
    challenge: Option<String>,
}

async fn webhook_verify(State(st): State<Arc<AppState>>, Query(q): Query<VerifyQuery>) -> Response {
    let expected = &st.config.verify_token;
    let failure = if q.mode.as_deref() != Some("subscribe") {
        Some("hub.mode is not \"subscribe\"")
    } else if expected.is_empty() {
        Some("META_VERIFY_TOKEN is not configured on the server")
    } else if q.verify_token.as_ref() != Some(expected) {
        Some("the verify token does not match META_VERIFY_TOKEN")
    } else {
        None
    };
    match failure {
        None => {
            tracing::info!("webhook verification handshake accepted");
            q.challenge.unwrap_or_default().into_response()
        }
        Some(reason) => {
            tracing::warn!("webhook verification handshake rejected: {reason}");
            StatusCode::FORBIDDEN.into_response()
        }
    }
}

async fn webhook_receive(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let sig = headers
        .get("x-hub-signature-256")
        .and_then(|v| v.to_str().ok());
    tracing::info!(
        "webhook POST received: {} bytes, signature header {}",
        body.len(),
        if sig.is_some() { "present" } else { "missing" }
    );
    if !meta::verify_signature(&body, sig, &st.config.app_secret) {
        tracing::warn!(
            "webhook POST rejected: the signature does not match META_APP_SECRET (secret configured: {}, header present: {}); check that the secret is this app's secret",
            !st.config.app_secret.is_empty(),
            sig.is_some()
        );
        return StatusCode::UNAUTHORIZED;
    }
    let Ok(payload) = serde_json::from_slice::<WebhookPayload>(&body) else {
        tracing::warn!("webhook POST rejected: the body is not a valid webhook payload");
        return StatusCode::BAD_REQUEST;
    };
    let events = payload.leadgen_events();
    if events.is_empty() {
        tracing::warn!(
            "webhook POST accepted but it holds no leadgen events (object: {}); is the leadgen field switched on?",
            payload.object
        );
    } else {
        tracing::info!(
            "webhook POST accepted: {} leadgen event(s): {}",
            events.len(),
            events
                .iter()
                .map(|e| format!("lead {} on Page {}", e.leadgen_id, e.page_id))
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    // Meta wants a fast 200 and retries otherwise: process after responding.
    tokio::spawn(async move {
        for ev in events {
            st.process_event(ev).await;
        }
    });
    StatusCode::OK
}

// ---------- app API (read-only) ----------

async fn api_config(State(st): State<Arc<AppState>>) -> Json<ConfigResponse> {
    let mut pages = Vec::new();
    for page in st.pages.iter().filter(|p| !p.id.is_empty()) {
        pages.push(PageInfo {
            id: page.id.clone(),
            name: page.display_name().await,
        });
    }
    Json(ConfigResponse {
        vapid_public_key: Some(st.pusher.public_key.clone()).filter(|k| !k.is_empty()),
        push_enabled: st.pusher.enabled(),
        meta_configured: st.any_graph_configured(),
        pages,
    })
}

#[derive(Deserialize)]
struct SubscriptionKeys {
    p256dh: String,
    auth: String,
}

/// The browser's `PushSubscription.toJSON()`.
#[derive(Deserialize)]
struct SubscriptionBody {
    endpoint: Option<String>,
    keys: Option<SubscriptionKeys>,
}

async fn subscribe(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(b): Json<SubscriptionBody>,
) -> Response {
    let (Some(endpoint), Some(keys)) = (
        b.endpoint
            .filter(|e| e.starts_with("https://") || e.starts_with("http://")),
        b.keys,
    ) else {
        return fail(StatusCode::BAD_REQUEST, "invalid push subscription");
    };
    let sub = Subscription {
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        user_agent: headers
            .get("user-agent")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string(),
        added_at: None,
    };
    match st.store.add_subscription(sub).await {
        Ok(()) => (StatusCode::CREATED, Json(OkResponse { ok: true })).into_response(),
        Err(e) => server_error(e),
    }
}

async fn unsubscribe(State(st): State<Arc<AppState>>, Json(b): Json<SubscriptionBody>) -> Response {
    if let Some(endpoint) = b.endpoint {
        if let Err(e) = st.store.remove_subscription(&endpoint).await {
            return server_error(e);
        }
    }
    Json(OkResponse { ok: true }).into_response()
}

async fn list_leads(State(st): State<Arc<AppState>>) -> Json<LeadsResponse> {
    let leads = st
        .store
        .list_leads()
        .await
        .into_iter()
        .map(|l| LeadSummary {
            id: l.id,
            title: l.title,
            created_time: l.created_time,
            page_id: l.page_id,
            form_name: l.form_name,
            campaign_name: l.campaign_name,
            platform: l.platform,
            ad: l.ad_name.or(l.ad_id),
            is_organic: l.is_organic,
        })
        .collect();
    Json(LeadsResponse { leads })
}

#[derive(Deserialize)]
struct RefreshQuery {
    refresh: Option<String>,
}

async fn get_lead(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<RefreshQuery>,
) -> Response {
    let Some(mut lead) = st.store.get_lead(&id).await else {
        return fail(StatusCode::NOT_FOUND, "lead not found");
    };
    if q.refresh.as_deref() == Some("1")
        && st
            .page_for_id(lead.page_id.as_deref().unwrap_or(""))
            .is_some_and(|p| p.graph.configured())
    {
        let ev = LeadgenEvent {
            leadgen_id: lead.id.clone(),
            page_id: lead.page_id.clone().unwrap_or_default(),
            form_id: lead.form_id.clone(),
            ..LeadgenEvent::default()
        };
        match st.ingest(&ev, lead.source).await {
            Ok((fresh, _)) => lead = fresh,
            Err(e) => return server_error(e),
        }
    }
    Json(LeadResponse { lead }).into_response()
}

#[derive(Deserialize)]
struct SyncQuery {
    page_id: Option<String>,
}

/// Sync with Meta: reads the leads of the requested Page's forms (or every configured Page when
/// `page_id` is omitted or `"all"`) and reconciles the cache (no notifications). Nothing is
/// written to Meta.
async fn sync(State(st): State<Arc<AppState>>, Query(q): Query<SyncQuery>) -> Response {
    let requested = q
        .page_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all");
    let first_named = st.first_named_page_id().map(str::to_string);
    let targets: Vec<&PageRuntime> = match requested {
        Some(pid) => match st
            .pages
            .iter()
            .find(|p| p.id == pid && p.graph.configured())
        {
            Some(page) => vec![page],
            None => {
                return fail(
                    StatusCode::BAD_REQUEST,
                    format!("Page {pid} is not configured."),
                );
            }
        },
        None => st
            .pages
            .iter()
            .filter(|p| !p.id.is_empty() && p.graph.configured())
            .collect(),
    };
    if targets.is_empty() {
        return fail(
            StatusCode::BAD_REQUEST,
            "Set META_PAGE_ID and META_PAGE_ACCESS_TOKEN first.",
        );
    }

    let mut last = st.last_sync.lock().await;
    let mut total = reconcile::Report::default();
    let multi = targets.len() > 1;
    for page in targets {
        if let Some((at, report)) = last.get(&page.id) {
            if at.elapsed() < SYNC_MIN_INTERVAL {
                tracing::info!(
                    "sync (Page {}): answered from the sync {:?} ago",
                    page.id,
                    at.elapsed()
                );
                total.merge(report);
                continue;
            }
        }
        let started = std::time::Instant::now();
        tracing::info!("import: reading forms and leads for Page {}", page.id);
        let include_unassigned = first_named.as_deref() == Some(page.id.as_str());
        match reconcile::import(
            &page.graph,
            &st.store,
            &page.id,
            include_unassigned,
            Utc::now(),
        )
        .await
        {
            Ok(report) => {
                tracing::info!(
                    "import (Page {}): {report:?} in {:?}",
                    page.id,
                    started.elapsed()
                );
                total.merge(&report);
                last.insert(page.id.clone(), (std::time::Instant::now(), report));
            }
            Err(e) => {
                tracing::warn!(
                    "import (Page {}) failed after {:?}: {e}",
                    page.id,
                    started.elapsed()
                );
                let msg = if multi {
                    format!("{}: {e}", page.display_name().await)
                } else {
                    e.to_string()
                };
                return fail(StatusCode::BAD_GATEWAY, msg);
            }
        }
    }
    Json(total).into_response()
}
