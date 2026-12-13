//! The provider registry. Every chat API the harness can drive is one
//! entry in [`REGISTRY`]: its models, its endpoint, its key, and the wire
//! behaviors that differ per service. Code that used to branch on
//! `is_grok_model(name) || is_reflection_model(name)` resolves the
//! provider once with [`for_model`] and reads the spec fields instead.
//! A new OpenAI-style provider is a new spec entry (plus, only when its
//! wire protocol differs, a new transport adapter); the loop, the
//! approvals, and the model selector do not change.
//!
//! Model catalogs live here, not in `config.rs`. The UI selector groups
//! are emitted from this table; only the Ollama LOCAL group is built
//! dynamically from the installed models at serve time. A spec's static
//! `models` list is the fallback the harness knows in advance: a
//! successful live fetch replaces the offered list with the provider's
//! current usable list, renames included; any failure leaves the static
//! list in place.

pub(crate) mod chat_completions;
pub(crate) mod ollama;
pub(crate) mod opencode;
pub(crate) mod reflection;
pub(crate) mod xai;

/// Hard cap for one provider SSE/NDJSON line (an event or a chat record).
/// The parser keeps only an incomplete trailing line, so this is also the
/// maximum partial-line buffer a provider can grow.
pub(crate) const MAX_PROVIDER_EVENT_BYTES: usize = 8 * 1024 * 1024;

/// Tool calls accepted from one provider response. The Chat Completions
/// transport assembles fragmented calls internally, so it must enforce the
/// same bound before the tool loop can see the finished batch.
pub(crate) const MAX_TOOL_CALLS_PER_RESPONSE: usize = 64;

/// Total serialized tool-call payload accepted from one provider response.
/// Arguments are the bulk of this; ids and names count too so a provider
/// cannot move the same unbounded data into metadata.
pub(crate) const MAX_TOOL_CALL_BYTES_PER_RESPONSE: usize = 4 * 1024 * 1024;

/// One tool call's serialized arguments.
pub(crate) const MAX_TOOL_ARG_BYTES_PER_CALL: usize = 1024 * 1024;

/// Cumulative wire bytes accepted from one provider response, including
/// empty keep-alive events. This stops a peer that streams forever without
/// ever producing model output.
pub(crate) const MAX_PROVIDER_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

/// A non-streaming response can carry a whole round at once.
pub(crate) const MAX_PROVIDER_NONSTREAM_BYTES: usize = 64 * 1024 * 1024;

/// Error bodies are only for diagnostics; do not buffer an unbounded one.
pub(crate) const MAX_PROVIDER_ERROR_BYTES: usize = 64 * 1024;

/// Prefix on stream errors caused by a size budget. The tool loop treats
/// these as fatal for the round instead of retrying a non-streaming call.
pub(crate) const STREAM_LIMIT_ERROR_PREFIX: &str = "provider stream limit:";

/// Read a response body without letting a provider grow memory past
/// `max_bytes`. The content-length check only avoids the body transfer;
/// the streaming count is the authority for chunked/compressed responses.
pub(crate) async fn read_body_capped(
    response: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, String> {
    use tokio_stream::StreamExt as _;
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes as u64)
    {
        return Err(format!(
            "{label} exceeded the {max_bytes} byte response limit"
        ));
    }
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("{label} body read failed: {error}"))?;
        if body.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "{label} exceeded the {max_bytes} byte response limit"
            ));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Error text is diagnostic and bounded; a refused response must not be
/// able to allocate an unbounded string before it is clipped for display.
/// Keep the beginning, which usually carries the provider's explanation.
pub(crate) async fn read_error_text(
    response: reqwest::Response,
    max_bytes: usize,
) -> String {
    use tokio_stream::StreamExt as _;
    let mut body = Vec::new();
    let mut truncated = false;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let Ok(chunk) = chunk else {
            break;
        };
        let remaining = max_bytes.saturating_sub(body.len());
        if remaining == 0 {
            truncated = true;
            break;
        }
        let take = remaining.min(chunk.len());
        body.extend_from_slice(&chunk[..take]);
        if take < chunk.len() {
            truncated = true;
            break;
        }
    }
    let mut text = String::from_utf8_lossy(&body).into_owned();
    if truncated {
        text.push_str("\n... [error body truncated]");
    }
    text
}

/// Which transport adapter serves a provider.
pub(crate) enum Transport {
    /// The Ollama daemon (local or the `:cloud` catalog): NDJSON on
    /// `/api/chat`, tool results addressed by `tool_name`, one
    /// think-disabled retry, and a non-streaming fallback.
    Ollama,
    /// OpenAI-style Chat Completions over SSE: tool results addressed
    /// by `tool_call_id`, usage on the final chunk.
    ChatCompletions,
}

/// How a provider's `/models` response is parsed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CatalogFormat {
    /// OpenAI's `{ "data": [{ "id": ... }] }` list.
    OpenAI,
    /// OpenAI's list plus OpenCode's chat/tool/modality/limit metadata.
    OpenCode,
    /// Ollama's daemon cloud catalog.
    OllamaCloud,
}

/// One provider entry in [`REGISTRY`].
pub(crate) struct ProviderSpec {
    /// Registry id: "Ollama", "xAI", "Reflection", "OpenCode". Stable
    /// across display renames; the id is what `by_id` and history lookups
    /// key on.
    pub id: &'static str,
    /// Sentence-case name for operator-facing text ("Grok", "Reflection").
    pub display: &'static str,
    /// The selector group these models appear in ("GROK", "REFLECTION").
    /// Ollama's entry claims "OLLAMA" for the cloud catalog; the LOCAL
    /// group is built from the installed models at serve time.
    pub group_name: &'static str,
    /// Egress host named in the startup banner and cloud warnings.
    pub host: &'static str,
    /// The chat endpoint. `None` for Ollama: its URL comes from the
    /// Ollama client and its transport lives in [`ollama`].
    pub chat_url: Option<&'static str>,
    /// The static model catalog: what the harness knows in advance,
    /// offered whenever the live fetch is unavailable. It must contain
    /// the models the spec behaviors were verified against — and, on
    /// the default provider, the default model. Ollama's is the
    /// published cloud catalog; its local models are discovered at
    /// serve time.
    pub models: &'static [&'static str],
    /// Prefix added to selector/display names but stripped before an API
    /// request. Gateways whose ids overlap another provider use this to
    /// keep routing unambiguous (`opencode/<id>`).
    pub selector_prefix: Option<&'static str>,
    /// Prefix added to the stable conversation id sent in
    /// `cache_conversation_header`. OpenCode expects `ses_...`.
    pub conversation_id_prefix: Option<&'static str>,
    /// Shape and filtering rules for the live model-list response.
    pub catalog_format: CatalogFormat,
    /// The environment / harness-keys variable holding this provider's
    /// API key. `None` when the provider needs no key.
    pub key_env: Option<&'static str>,
    /// True when prompts, tool outputs, and anything a tool reads leave
    /// this machine when this provider's models are selected.
    pub cloud: bool,
    /// True when `reasoning_effort` is sent on every request, and when
    /// this provider's approval dialogs can change the level for the
    /// next round. One field for both: a provider that accepts effort
    /// on requests but not on dialogs has not shown up yet, and the
    /// split can be added when one does.
    pub supports_reasoning_effort: bool,
    /// True when outbound requests must replay the readable reasoning
    /// trace (`reasoning_content`) on earlier assistant messages.
    /// Verified live against Reflection on 2026-11-17: required there,
    /// refused by xAI. See the note on [`reflection::SPEC`].
    pub replays_reasoning: bool,
    /// True when this provider's models accept image content in a
    /// message (`view_img` attaches the normalized PNG pixels). False
    /// for text-only APIs such as Reflection, whose endpoint rejects a
    /// conversation containing an image with HTTP 400. For Ollama the
    /// provider-level value is true; the per-model answer comes from the
    /// daemon's `vision` capability (see
    /// [`crate::models::model_accepts_images`]). Live per-model metadata
    /// takes precedence when the catalog reports input modalities.
    pub supports_images: bool,
    /// The provider's published context window for this spec's models, in
    /// tokens, when every model in the catalog shares one figure. Used by
    /// the context-budget monitor; the pre-run guide dialog covers specs
    /// and models without a published figure. Live per-model metadata
    /// takes precedence. Ollama is `None` here: its live window is
    /// per-model `num_ctx`, read from `/api/show`.
    pub context_window: Option<u64>,
    /// Where the provider's live model catalog comes from, fetched once at
    /// startup, best-effort. An absolute URL for Chat Completions specs
    /// (the OpenAI-compatible `/v1/models`; the request carries the
    /// provider key). A daemon-relative path for the Ollama spec (no key:
    /// a signed-in daemon answers with the cloud catalog). `None` when the
    /// provider has no such endpoint. Any failure — no key, timeout, odd
    /// shape, empty list — leaves the spec's static `models` in place.
    pub models_endpoint: Option<&'static str>,
    /// Which transport adapter serves this provider.
    pub transport: Transport,
    /// HTTP header that pins this run's requests to one cache server.
    /// The value is the run id with `conversation_id_prefix` applied.
    /// xAI Chat Completions uses `x-grok-conv-id` (docs, 2026-03).
    /// Reflection's prompt-cache fields do not change caching. Ollama has
    /// no such header; it reuses a stable prefix in the daemon.
    pub cache_conversation_header: Option<&'static str>,
    /// Static headers sent on every chat request. Reflection accepts
    /// `Reflection-Missing-Reasoning-Strategy: auto` so an assistant
    /// turn that returned no reasoning is not a 400. The header adds
    /// no tokens. Empty for providers that have no such header.
    pub request_headers: &'static [(&'static str, &'static str)],
}

/// Every provider, in selector order. Ollama first: it is the default
/// path and the group list starts with its two groups.
pub(crate) const REGISTRY: &[ProviderSpec] = &[
    ollama::SPEC,
    xai::SPEC,
    reflection::SPEC,
    opencode::SPEC,
];

/// The provider registered under `id`.
pub(crate) fn by_id(id: &str) -> Option<&'static ProviderSpec> {
    REGISTRY.iter().find(|spec| spec.id == id)
}

/// The provider serving `name`. Model-name validation is separate
/// (`config::is_known_model` gates `/model` and the selector); any name
/// outside the Chat Completions catalogs is served by Ollama, whose
/// local models are only known at serve time.
pub(crate) fn for_model(name: &str) -> &'static ProviderSpec {
    // A selector prefix is provider identity, independent of today's live
    // catalog. Validation still decides whether the name may be selected.
    for spec in REGISTRY {
        if spec
            .selector_prefix
            .is_some_and(|prefix| name.starts_with(prefix))
        {
            return spec;
        }
    }
    for spec in REGISTRY {
        if matches!(spec.transport, Transport::ChatCompletions) && catalog_contains(spec, name) {
            return spec;
        }
    }
    &ollama::SPEC
}

/// Live model catalogs fetched at startup, keyed by spec id. An absent
/// entry means the fetch did not run or failed: every reader then uses
/// the spec's static catalog. A fetch that parses to nothing is a
/// failure and never replaces the static list.
#[derive(Clone, Debug, Default)]
pub(crate) struct LiveCatalog {
    /// Raw upstream ids, without the selector prefix.
    pub models: Vec<String>,
    /// Per-model facts keyed by the same raw upstream id.
    pub metadata: std::collections::HashMap<String, ModelMetadata>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ModelMetadata {
    pub context_window: Option<u64>,
    /// `None` means the catalog did not report modalities; the spec's
    /// conservative provider default then applies.
    pub supports_images: Option<bool>,
}

static LIVE_CATALOGS: std::sync::LazyLock<
    std::sync::RwLock<std::collections::HashMap<&'static str, LiveCatalog>>,
> = std::sync::LazyLock::new(|| std::sync::RwLock::new(std::collections::HashMap::new()));

/// Record a live catalog with no extra metadata. Existing providers and
/// tests use this form; OpenCode supplies metadata through the companion
/// setter below.
#[cfg(test)]
pub(crate) fn set_live_catalog(id: &'static str, models: Vec<String>) {
    set_live_catalog_with_metadata(
        id,
        LiveCatalog {
            models,
            metadata: std::collections::HashMap::new(),
        },
    );
}

pub(crate) fn set_live_catalog_with_metadata(id: &'static str, catalog: LiveCatalog) {
    if let Ok(mut map) = LIVE_CATALOGS.write() {
        map.insert(id, catalog);
    }
}

/// Drop every live catalog. Test isolation only: the map is per-process.
#[cfg(test)]
pub(crate) fn clear_live_catalogs() {
    if let Ok(mut map) = LIVE_CATALOGS.write() {
        map.clear();
    }
}

/// The selector/display name for an upstream model id.
pub(crate) fn selector_name(spec: &ProviderSpec, model: &str) -> String {
    if let Some(prefix) = spec.selector_prefix
        && !model.starts_with(prefix)
    {
        format!("{prefix}{model}")
    } else {
        model.to_string()
    }
}

/// The id sent to the provider API for a selector/display name.
pub(crate) fn upstream_model_name<'a>(spec: &ProviderSpec, model: &'a str) -> &'a str {
    spec.selector_prefix
        .and_then(|prefix| model.strip_prefix(prefix))
        .unwrap_or(model)
}

/// The model names offered for `spec`: the live catalog when startup
/// fetched one — the provider's current list, renames included — else
/// the spec's static catalog, the list the harness knows in advance.
pub(crate) fn catalog(spec: &ProviderSpec) -> Vec<String> {
    let raw = if let Ok(map) = LIVE_CATALOGS.read()
        && let Some(catalog) = map.get(spec.id)
    {
        catalog.models.clone()
    } else {
        spec.models.iter().map(|model| model.to_string()).collect()
    };
    raw.into_iter()
        .map(|model| selector_name(spec, &model))
        .filter(|model| crate::config::is_safe_model_name(model))
        .collect()
}

/// True when `name` is offered under `spec`'s catalog (live or static).
pub(crate) fn catalog_contains(spec: &ProviderSpec, name: &str) -> bool {
    catalog(spec).iter().any(|model| model == name)
}

/// Live metadata for one selected model, when the catalog supplied it.
pub(crate) fn model_metadata(spec: &ProviderSpec, name: &str) -> Option<ModelMetadata> {
    let raw = upstream_model_name(spec, name);
    LIVE_CATALOGS
        .read()
        .ok()?
        .get(spec.id)?
        .metadata
        .get(raw)
        .cloned()
}

/// The selected model's published context window, falling back to the
/// provider-wide figure only when the catalog has no per-model value.
pub(crate) fn model_context_window(spec: &ProviderSpec, name: &str) -> Option<u64> {
    model_metadata(spec, name)
        .and_then(|metadata| metadata.context_window)
        .or(spec.context_window)
}

/// The selected model's image support. A catalog that reported text-only
/// modalities is authoritative; missing metadata uses the spec default.
pub(crate) fn model_supports_images(spec: &ProviderSpec, name: &str) -> bool {
    model_metadata(spec, name)
        .and_then(|metadata| metadata.supports_images)
        .unwrap_or(spec.supports_images)
}

/// Upper bound on a fetched catalog. A provider listing more than this is
/// treated as a broken response, not a selector offer.
const MAX_CATALOG_MODELS: usize = 500;

fn push_catalog_name(names: &mut Vec<String>, name: String) {
    if !names.iter().any(|existing| existing == &name) {
        names.push(name);
    }
}

/// Parse an OpenAI-compatible `/v1/models` body into model ids.
pub(crate) fn parse_openai_models(body: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(data) = value.get("data").and_then(|item| item.as_array()) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for entry in data {
        let Some(id) = entry.get("id").and_then(|item| item.as_str()) else {
            continue;
        };
        if crate::config::is_safe_model_name(id) {
            push_catalog_name(&mut names, id.to_string());
        }
        if names.len() >= MAX_CATALOG_MODELS {
            break;
        }
    }
    names
}

/// Parse OpenCode Console's OpenAI-shaped list, retaining only paid chat
/// models that advertise tool support. Free-tier chat models are available
/// only inside OpenCode and return 403 to external harnesses.
pub(crate) fn parse_opencode_catalog(body: &str) -> LiveCatalog {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return LiveCatalog::default();
    };
    let Some(data) = value.get("data").and_then(|item| item.as_array()) else {
        return LiveCatalog::default();
    };
    let mut catalog = LiveCatalog::default();
    for entry in data {
        if entry.get("type").and_then(|item| item.as_str()) != Some("chat")
            || entry.pointer("/capabilities/tools/supported").and_then(|item| item.as_bool())
                != Some(true)
        {
            continue;
        }
        let Some(id) = entry.get("id").and_then(|item| item.as_str()) else {
            continue;
        };
        if !crate::config::is_safe_model_name(id)
            || !crate::config::is_safe_model_name(&selector_name(&opencode::SPEC, id))
            || opencode_model_is_free(entry)
        {
            continue;
        }
        if catalog.models.iter().any(|known| known == id) {
            continue;
        }
        let context_window = entry
            .pointer("/limit/context")
            .and_then(|item| item.as_u64())
            .filter(|tokens| *tokens > 0);
        let supports_images = entry
            .pointer("/modalities/input")
            .and_then(|item| item.as_array())
            .map(|items| {
                items.iter().any(|item| {
                    item.as_str()
                        .is_some_and(|media| media.starts_with("image/"))
                })
            });
        catalog.metadata.insert(
            id.to_string(),
            ModelMetadata {
                context_window,
                supports_images,
            },
        );
        catalog.models.push(id.to_string());
        if catalog.models.len() >= MAX_CATALOG_MODELS {
            break;
        }
    }
    catalog
}

fn opencode_model_is_free(entry: &serde_json::Value) -> bool {
    if entry
        .get("id")
        .and_then(|item| item.as_str())
        .is_some_and(|id| id.to_ascii_lowercase().ends_with("-free"))
    {
        return true;
    }
    let input = entry.pointer("/cost/text/input/price").and_then(|v| v.as_f64());
    let output = entry.pointer("/cost/text/output/price").and_then(|v| v.as_f64());
    matches!((input, output), (Some(0.0), Some(0.0)))
}

/// Parse a daemon cloud-catalog body (`{"models":[{"name":...}]}`) into
/// selector names. The `:cloud` suffix is the selector's contract — a
/// name that does not carry it (or a `-cloud` tag) gets it appended, the
/// same mapping the official Ollama app applies.
pub(crate) fn parse_ollama_cloud_models(body: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(models) = value.get("models").and_then(|item| item.as_array()) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for entry in models {
        let name = entry
            .get("name")
            .and_then(|item| item.as_str())
            .or_else(|| entry.get("model").and_then(|item| item.as_str()));
        let Some(name) = name else {
            continue;
        };
        let trimmed = name.trim().trim_end_matches(":latest");
        if trimmed.is_empty() {
            continue;
        }
        let selector_name = if trimmed.ends_with(":cloud")
            || trimmed
                .rsplit(':')
                .next()
                .is_some_and(|tag| tag.ends_with("-cloud"))
        {
            trimmed.to_string()
        } else {
            format!("{trimmed}:cloud")
        };
        if crate::config::is_safe_model_name(&selector_name) {
            push_catalog_name(&mut names, selector_name);
        }
        if names.len() >= MAX_CATALOG_MODELS {
            break;
        }
    }
    names
}

fn catalog_client() -> &'static reqwest::Client {
    static CLIENT: std::sync::LazyLock<reqwest::Client> = std::sync::LazyLock::new(|| {
        reqwest::Client::builder()
            // A catalog fetch must never stall the harness start.
            .connect_timeout(std::time::Duration::from_secs(2))
            .timeout(std::time::Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    });
    &CLIENT
}

/// Fetch `spec`'s live model catalog once at startup. Chat Completions
/// specs authenticate with their provider key and hit the absolute
/// `/v1/models` URL; the Ollama spec asks the daemon at the relative
/// path (a signed-in daemon answers with the cloud catalog). The fetch
/// sends no prompts — only the key the provider already holds.
pub(crate) async fn fetch_live_catalog(
    spec: &ProviderSpec,
    daemon_url: &str,
) -> Result<LiveCatalog, String> {
    let Some(endpoint) = spec.models_endpoint else {
        return Err("this provider declares no model-list endpoint".into());
    };
    let body = match spec.transport {
        Transport::Ollama => {
            let url = format!(
                "{}/{}",
                daemon_url.trim_end_matches('/'),
                endpoint.trim_start_matches('/')
            );
            let response = catalog_client()
                .get(&url)
                .send()
                .await
                .map_err(|error| format!("request failed: {error}"))?;
            if !response.status().is_success() {
                return Err(format!("HTTP {}", response.status()));
            }
            let body = response
                .text()
                .await
                .map_err(|error| format!("response unreadable: {error}"))?;
            let models = parse_ollama_cloud_models(&body);
            return if models.is_empty() {
                Err("the daemon listed no cloud models (not signed in?)".into())
            } else {
                Ok(LiveCatalog {
                    models,
                    metadata: std::collections::HashMap::new(),
                })
            };
        }
        Transport::ChatCompletions => {
            let Some(key_env) = spec.key_env else {
                return Err("this provider needs no key, so it has no list to fetch".into());
            };
            let Some(Some(key)) = crate::keys::installed_provider_key(key_env) else {
                return Err(format!("{key_env} is not set, so the catalog is not fetched"));
            };
            let response = catalog_client()
                .get(endpoint)
                .bearer_auth(key)
                .send()
                .await
                .map_err(|error| format!("request failed: {error}"))?;
            if !response.status().is_success() {
                return Err(format!("HTTP {}", response.status()));
            }
            response
                .text()
                .await
                .map_err(|error| format!("response unreadable: {error}"))?
        }
    };
    let catalog = match spec.catalog_format {
        CatalogFormat::OpenAI => LiveCatalog {
            models: parse_openai_models(&body),
            metadata: std::collections::HashMap::new(),
        },
        CatalogFormat::OpenCode => parse_opencode_catalog(&body),
        CatalogFormat::OllamaCloud => unreachable!("Ollama cloud catalogs return above"),
    };
    if catalog.models.is_empty() {
        return Err("the provider listed no usable models".into());
    }
    Ok(catalog)
}

/// Every provider API-key variable name. One list: `keys.rs` parses
/// exactly these from the harness-keys file, and every environment-scrub
/// site — the `harden.rs` re-exec scan and the `capture.rs` tool-child
/// scrub — derives from it through [`is_secret_var`] /
/// [`secret_env_vars`]. Adding a provider means its key name appears here
/// once; no scrub list can miss it.
pub(crate) const KEY_ENV_VARS: &[&str] = &[xai::KEY_ENV, reflection::KEY_ENV, opencode::KEY_ENV];

/// True when `name` is a secret variable the harness must keep out of
/// child processes and `/proc/<pid>/environ`. The history passphrase is
/// a peer of the provider keys everywhere a secret must not travel.
pub(crate) fn is_secret_var(name: &str) -> bool {
    KEY_ENV_VARS.contains(&name) || name == "HARNESS_DB_KEY"
}

/// The secret variable names, for code that scrubs or parses them all.
pub(crate) fn secret_env_vars() -> impl Iterator<Item = &'static str> {
    KEY_ENV_VARS.iter().copied().chain(std::iter::once("HARNESS_DB_KEY"))
}

/// Decode as many complete characters as `bytes` carries, draining what
/// decoded. Returns `None` when the head of the buffer is an incomplete
/// multibyte character — a TCP chunk can split one mid-sequence, and the
/// rest must wait for the next chunk. Permanently invalid bytes are
/// skipped rather than stalling the stream; both transports feed through
/// this so a split character costs at most a few held-back bytes, never
/// the whole chunk (complete lines included) that a
/// from_utf8-and-continue read would have discarded.
pub(crate) fn take_decodable(bytes: &mut Vec<u8>) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    // One pass: copy valid segments, skip invalid sequences, and leave a
    // trailing partial multibyte sequence for the next chunk. The old
    // per-byte `remove(0)` was quadratic on an invalid-byte flood.
    let mut out = String::new();
    let mut consumed = 0usize;
    let mut rest = bytes.as_slice();
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                out.push_str(valid);
                consumed += rest.len();
                break;
            }
            Err(error) => {
                let valid = error.valid_up_to();
                if valid > 0 {
                    // The valid prefix ends exactly at a character boundary.
                    out.push_str(std::str::from_utf8(&rest[..valid]).unwrap_or(""));
                    consumed += valid;
                    rest = &rest[valid..];
                }
                match error.error_len() {
                    Some(invalid) => {
                        consumed += invalid;
                        rest = &rest[invalid..];
                    }
                    None => break, // partial character; wait for more bytes
                }
            }
        }
    }
    if consumed == 0 {
        return None;
    }
    bytes.drain(..consumed);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_spec_is_registered_once_and_reachable_by_id() {
        assert_eq!(REGISTRY.len(), 4);
        assert!(by_id("Ollama").is_some());
        assert!(by_id("xAI").is_some());
        assert!(by_id("Reflection").is_some());
        assert!(by_id("OpenCode").is_some());
        assert!(by_id("xAI").unwrap().id == "xAI");
        let ids: Vec<&str> = REGISTRY.iter().map(|spec| spec.id).collect();
        for (index, id) in ids.iter().enumerate() {
            assert!(
                !ids[..index].contains(id),
                "{id} is registered more than once"
            );
        }
    }

    #[test]
    fn image_support_is_declared_per_provider() {
        assert!(ollama::SPEC.supports_images);
        assert!(xai::SPEC.supports_images);
        assert!(!reflection::SPEC.supports_images);
        assert!(!opencode::SPEC.supports_images);
    }

    #[tokio::test]
    async fn image_acceptance_follows_the_provider_spec() {
        let ollama = ollama_rs::Ollama::builder()
            .host("http://127.0.0.1")
            .port(1)
            .build();
        assert_eq!(
            crate::models::model_accepts_images(&ollama, "Beam-1.0-501B-A23B").await,
            Some(false)
        );
        assert_eq!(
            crate::models::model_accepts_images(&ollama, "grok-4.7").await,
            Some(true)
        );
        // An unsafe name never reaches the daemon: unknown, not refused.
        assert_eq!(
            crate::models::model_accepts_images(&ollama, "bad'name:1b").await,
            None
        );
    }

    #[test]
    fn for_model_resolves_catalogs_and_defaults_to_ollama() {
        assert_eq!(for_model("grok-4.7").id, "xAI");
        assert_eq!(for_model("grok-4.5").id, "xAI");
        assert_eq!(for_model("opencode/grok-4.7").id, "OpenCode");
        assert_eq!(for_model("opencode/kimi-k3").id, "OpenCode");
        assert_eq!(for_model("Beam-1.0-501B-A23B").id, "Reflection");
        assert_eq!(for_model("gemma4:31b-cloud").id, "Ollama");
        assert_eq!(for_model("lfm2.5:8b").id, "Ollama");
        assert_eq!(for_model("whatever-tag").id, "Ollama");
    }

    #[test]
    fn catalogs_do_not_overlap_between_providers() {
        for spec in REGISTRY {
            for model in spec.models {
                let selected = selector_name(spec, model);
                for other in REGISTRY {
                    if other.id != spec.id {
                        assert!(
                            !other.models.iter().any(|raw| selector_name(other, raw) == selected),
                            "{selected} is listed by both {} and {}",
                            spec.id,
                            other.id
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn the_secret_list_covers_every_provider_key() {
        for spec in REGISTRY {
            if let Some(key_env) = spec.key_env {
                assert!(
                    KEY_ENV_VARS.contains(&key_env),
                    "{key_env} is missing from KEY_ENV_VARS; every scrub site derives from it"
                );
            }
        }
        assert!(is_secret_var("XAI_API_KEY"));
        assert!(is_secret_var("REFLECTION_API_KEY"));
        assert!(is_secret_var("OPENCODE_API_KEY"));
        assert!(is_secret_var("HARNESS_DB_KEY"));
        assert!(!is_secret_var("HARNESS_HANDOFF_FD"));
        let all: Vec<&str> = secret_env_vars().collect();
        assert_eq!(
            all,
            ["XAI_API_KEY", "REFLECTION_API_KEY", "OPENCODE_API_KEY", "HARNESS_DB_KEY"]
        );
    }

    #[test]
    fn cache_headers_follow_the_provider_that_can_use_them() {
        assert_eq!(xai::SPEC.cache_conversation_header, Some("x-grok-conv-id"));
        assert!(xai::SPEC.request_headers.is_empty());
        assert!(reflection::SPEC.cache_conversation_header.is_none());
        assert_eq!(
            reflection::SPEC.request_headers,
            [("Reflection-Missing-Reasoning-Strategy", "auto")]
        );
        assert!(ollama::SPEC.cache_conversation_header.is_none());
        assert!(ollama::SPEC.request_headers.is_empty());
        assert_eq!(opencode::SPEC.cache_conversation_header, Some("x-opencode-session"));
        assert_eq!(opencode::SPEC.conversation_id_prefix, Some("ses_"));
        let headers = opencode::SPEC.request_headers;
        assert_eq!(headers.len(), 1);
        assert_eq!(headers[0].0, "User-Agent");
        assert_eq!(
            headers[0].1,
            concat!("llm_rnd_harness/", env!("CARGO_PKG_VERSION"))
        );
    }

    #[test]
    fn a_published_context_window_is_declared_on_the_spec() {
        // The budget monitor reads the window from the spec: the figure
        // the pre-run guide dialog exists to cover is the `None` case.
        assert_eq!(xai::SPEC.context_window, Some(500_000));
        assert_eq!(reflection::SPEC.context_window, None);
        assert_eq!(ollama::SPEC.context_window, None);
        assert_eq!(opencode::SPEC.context_window, None);
    }

    #[test]
    fn every_spec_declares_its_model_list_endpoint() {
        // Chat Completions specs use their absolute OpenAI-compatible
        // /v1/models; the Ollama spec uses the daemon-relative cloud
        // path (no key).
        assert_eq!(xai::SPEC.models_endpoint.as_deref(), Some("https://api.x.ai/v1/models"));
        assert_eq!(
            reflection::SPEC.models_endpoint.as_deref(),
            Some("https://api.reflection.ai/openai/v1/models")
        );
        assert_eq!(ollama::SPEC.models_endpoint.as_deref(), Some("/api/v1/models/cloud"));
        assert_eq!(
            opencode::SPEC.models_endpoint.as_deref(),
            Some("https://opencode.ai/inference/v1/models")
        );
    }

    #[test]
    fn openai_model_lists_parse_into_safe_deduped_names() {
        let body = r#"{"object":"list","data":[
            {"id":"grok-4.8","object":"model"},
            {"id":"grok-4.8","object":"model"},
            {"id":"not a 'safe' name!"},
            {"object":"model"},
            {"id":"grok-4.7"}
        ]}"#;
        assert_eq!(
            parse_openai_models(body),
            ["grok-4.8".to_string(), "grok-4.7".to_string()]
        );
        assert!(parse_openai_models("not json").is_empty());
        assert!(parse_openai_models(r#"{"data":{}}"#).is_empty());
    }

    #[test]
    fn opencode_catalog_keeps_paid_tool_chat_models_and_metadata() {
        let body = r#"{"object":"list","data":[
            {"id":"grok-4.7","type":"chat","capabilities":{"tools":{"supported":true}},"modalities":{"input":["text","image/png"]},"limit":{"context":500000},"cost":{"text":{"input":{"price":2},"output":{"price":6}}}},
            {"id":"glm-5.3","type":"chat","capabilities":{"tools":{"supported":true}},"modalities":{"input":["text"]},"limit":{"context":1000000},"cost":{"text":{"input":{"price":0.56},"output":{"price":1.76}}}},
            {"id":"glm-5.3","type":"chat","capabilities":{"tools":{"supported":true}}},
            {"id":"embed-5","type":"embedding","capabilities":{"tools":{"supported":true}}},
            {"id":"no-tools","type":"chat","capabilities":{"tools":{"supported":false}}},
            {"id":"missing-tools","type":"chat"},
            {"id":"beam-free","type":"chat","capabilities":{"tools":{"supported":true}},"cost":{"text":{"input":{"price":0},"output":{"price":0}}}},
            {"id":"stealth-free","type":"chat","capabilities":{"tools":{"supported":true}},"cost":{"text":{"input":{"price":0},"output":{"price":0}}}},
            {"id":"bad'name","type":"chat","capabilities":{"tools":{"supported":true}}}
        ]}"#;
        let catalog = parse_opencode_catalog(body);
        assert_eq!(catalog.models, ["grok-4.7", "glm-5.3"]);
        let grok = catalog.metadata.get("grok-4.7").unwrap();
        assert_eq!(grok.context_window, Some(500_000));
        assert_eq!(grok.supports_images, Some(true));
        let glm = catalog.metadata.get("glm-5.3").unwrap();
        assert_eq!(glm.context_window, Some(1_000_000));
        assert_eq!(glm.supports_images, Some(false));
        assert!(parse_opencode_catalog("not json").models.is_empty());
        assert!(parse_opencode_catalog(r#"{"data":{}}"#).models.is_empty());
    }

    #[test]
    fn opencode_selector_names_are_namespaced_and_round_trip() {
        assert_eq!(selector_name(&opencode::SPEC, "grok-4.7"), "opencode/grok-4.7");
        assert_eq!(selector_name(&opencode::SPEC, "opencode/grok-4.7"), "opencode/grok-4.7");
        assert_eq!(upstream_model_name(&opencode::SPEC, "opencode/grok-4.7"), "grok-4.7");
        assert_eq!(upstream_model_name(&xai::SPEC, "grok-4.7"), "grok-4.7");
        assert!(crate::config::is_safe_model_name("opencode/grok-4.7"));
    }

    #[tokio::test]
    async fn opencode_live_metadata_drives_context_and_image_resolution() {
        clear_live_catalogs();
        let mut metadata = std::collections::HashMap::new();
        metadata.insert(
            "grok-4.7".to_string(),
            ModelMetadata {
                context_window: Some(500_000),
                supports_images: Some(true),
            },
        );
        metadata.insert(
            "glm-5.3".to_string(),
            ModelMetadata {
                context_window: Some(1_000_000),
                supports_images: Some(false),
            },
        );
        set_live_catalog_with_metadata(
            opencode::SPEC.id,
            LiveCatalog {
                models: vec!["grok-4.7".into(), "glm-5.3".into()],
                metadata,
            },
        );
        assert_eq!(catalog(&opencode::SPEC), ["opencode/grok-4.7", "opencode/glm-5.3"]);
        assert_eq!(for_model("opencode/grok-4.7").id, "OpenCode");
        assert_eq!(for_model("grok-4.7").id, "xAI");
        assert_eq!(model_context_window(&opencode::SPEC, "opencode/grok-4.7"), Some(500_000));
        assert!(model_supports_images(&opencode::SPEC, "opencode/grok-4.7"));
        assert!(!model_supports_images(&opencode::SPEC, "opencode/glm-5.3"));
        let ollama = ollama_rs::Ollama::builder()
            .host("http://127.0.0.1")
            .port(1)
            .build();
        assert_eq!(
            crate::models::provider_context_window(&ollama, "opencode/grok-4.7").await,
            Some(500_000)
        );
        assert_eq!(
            crate::models::model_accepts_images(&ollama, "opencode/grok-4.7").await,
            Some(true)
        );
        assert_eq!(
            crate::models::model_accepts_images(&ollama, "opencode/glm-5.3").await,
            Some(false)
        );
        let json = crate::config::model_groups_json(&crate::config::InstalledModels::default());
        assert!(json.contains("opencode/grok-4.7"), "{json}");
        clear_live_catalogs();
        // The static fallback remains namespaced and conservative.
        assert!(catalog_contains(&opencode::SPEC, "opencode/kimi-k3"));
        assert_eq!(model_context_window(&opencode::SPEC, "opencode/kimi-k3"), None);
        assert!(!model_supports_images(&opencode::SPEC, "opencode/kimi-k3"));
    }

    #[test]
    fn daemon_cloud_names_map_to_selector_cloud_names() {
        let body = r#"{"models":[
            {"name":"gemma4:31b"},
            {"name":"beam:latest"},
            {"name":"deepseek-v4:pro-cloud"},
            {"name":"glm-5.3:cloud"},
            {"name":"bad'name"},
            {"model":"mimo-v2.6-pro"}
        ]}"#;
        let names = parse_ollama_cloud_models(body);
        assert_eq!(
            names,
            [
                "gemma4:31b:cloud".to_string(),
                "beam:cloud".to_string(),
                "deepseek-v4:pro-cloud".to_string(),
                "glm-5.3:cloud".to_string(),
                "mimo-v2.6-pro:cloud".to_string(),
            ]
        );
        assert!(parse_ollama_cloud_models("{}").is_empty());
        assert!(parse_ollama_cloud_models(r#"{"models":[{"name":""}]}"#).is_empty());
    }

    #[test]
    fn a_live_catalog_replaces_the_static_one_until_cleared() {
        clear_live_catalogs();
        // Static first: the unknown model is not offered.
        assert!(!catalog_contains(&xai::SPEC, "grok-4.9"));
        set_live_catalog(
            xai::SPEC.id,
            vec!["grok-4.9".to_string(), "grok-4.7".to_string()],
        );
        // Live replaces: the static-only name is gone, the live one is
        // offered, and dispatch follows the live catalog.
        assert!(catalog_contains(&xai::SPEC, "grok-4.9"));
        assert!(!catalog_contains(&xai::SPEC, "grok-4.5"));
        assert_eq!(for_model("grok-4.9").id, "xAI");
        assert!(crate::config::is_known_model("grok-4.9"));
        // The selector groups follow the live catalog too.
        let json = crate::config::model_groups_json(&crate::config::InstalledModels::default());
        assert!(json.contains("grok-4.9"), "{json}");
        assert!(!json.contains("grok-4.5"), "{json}");
        clear_live_catalogs();
        assert!(!catalog_contains(&xai::SPEC, "grok-4.9"));
    }

    #[test]
    fn a_live_rename_updates_the_menu_and_the_static_list_answers_on_failure() {
        clear_live_catalogs();
        // The static fallback offers what the harness knows in advance.
        assert!(catalog_contains(&reflection::SPEC, "Beam-1.0-501B-A23B"));
        // The provider renamed its only model: the live list becomes the
        // menu, old name and all, and dispatch follows the live name.
        set_live_catalog(reflection::SPEC.id, vec!["Beam-1.0-A23B".to_string()]);
        assert!(catalog_contains(&reflection::SPEC, "Beam-1.0-A23B"));
        assert!(!catalog_contains(&reflection::SPEC, "Beam-1.0-501B-A23B"));
        assert_eq!(for_model("Beam-1.0-A23B").id, "Reflection");
        assert!(crate::config::is_known_model("Beam-1.0-A23B"));
        let json = crate::config::model_groups_json(&crate::config::InstalledModels::default());
        assert!(json.contains("Beam-1.0-A23B"), "{json}");
        assert!(!json.contains("Beam-1.0-501B-A23B"), "{json}");
        // No live list available: the hardcoded list answers again.
        clear_live_catalogs();
        assert!(catalog_contains(&reflection::SPEC, "Beam-1.0-501B-A23B"));
    }

    #[test]
    fn a_multibyte_character_split_across_chunks_is_not_dropped() {
        let mut bytes: Vec<u8> = Vec::new();
        // First chunk ends inside a three-byte character.
        bytes.extend_from_slice("data: {\"a\":\"".as_bytes());
        let split_char = "世".as_bytes(); // 3 bytes
        bytes.extend_from_slice(&split_char[..2]);
        assert_eq!(take_decodable(&mut bytes).as_deref(), Some("data: {\"a\":\""));
        // The partial character is held back, not decoded and not lost.
        assert_eq!(take_decodable(&mut bytes), None);
        // The second chunk completes it.
        bytes.extend_from_slice(&split_char[2..]);
        bytes.extend_from_slice("\"}\n".as_bytes());
        assert_eq!(take_decodable(&mut bytes).as_deref(), Some("世\"}\n"));
        assert_eq!(take_decodable(&mut bytes), None, "buffer drained");
    }

    #[test]
    fn an_invalid_byte_is_skipped_and_the_rest_still_decodes() {
        let mut bytes: Vec<u8> = vec![0xff, b'a'];
        // One pass skips the invalid byte and decodes the suffix instead
        // of removing one byte per call (quadratic on a flood).
        assert_eq!(take_decodable(&mut bytes).as_deref(), Some("a"));
        assert_eq!(take_decodable(&mut bytes), None);
    }

    #[test]
    fn fully_valid_input_decodes_in_one_step() {
        let mut bytes: Vec<u8> = "plain ascii line\n".as_bytes().to_vec();
        assert_eq!(take_decodable(&mut bytes).as_deref(), Some("plain ascii line\n"));
        assert!(bytes.is_empty());
    }

    #[test]
    fn invalid_byte_floods_decode_in_one_pass() {
        let mut bytes = vec![0xff; 100_000];
        assert_eq!(take_decodable(&mut bytes).as_deref(), Some(""));
        assert!(bytes.is_empty());

        let mut bytes = vec![0xff; 100_000];
        bytes.extend_from_slice("ok".as_bytes());
        assert_eq!(take_decodable(&mut bytes).as_deref(), Some("ok"));
        assert!(bytes.is_empty());
    }

    #[test]
    fn only_the_incomplete_utf8_tail_is_held_back() {
        for split in 1.."世".len() {
            let mut bytes = b"prefix ".to_vec();
            bytes.extend_from_slice(&"世".as_bytes()[..split]);
            let text = take_decodable(&mut bytes).expect("complete prefix");
            assert_eq!(text, "prefix ");
            assert_eq!(bytes, "世".as_bytes()[..split]);
            bytes.extend_from_slice(&"世".as_bytes()[split..]);
            assert_eq!(take_decodable(&mut bytes).as_deref(), Some("世"));
            assert!(bytes.is_empty());
        }
    }
}
