use crate::enrich::{lookup_movies, EnrichedEntry, MovieCache};
use crate::history::{group_history, HistoryCard};
use crate::read_watch_log;
use crate::tmdb::{TmdbClient, TmdbError};
use crate::WatchEntry;
use std::borrow::Cow;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub enum AppError {
    MissingLogPath,
    Io(std::io::Error),
    Tmdb(TmdbError),
}

#[derive(Debug, Clone)]
pub struct EnrichedHistory<T = EnrichedEntry> {
    pub entries: Vec<T>,
    pub cache_path: PathBuf,
    pub cache_warning: Option<String>,
    pub metadata_interrupted: bool,
}

pub fn load_enriched_history(
    log_path: &Path,
    cache_path: Option<&Path>,
    tmdb_api_key: Option<&str>,
) -> Result<EnrichedHistory, AppError> {
    load_history_with_preview(
        log_path,
        cache_path,
        tmdb_api_key,
        None::<fn(Vec<EnrichedEntry>)>,
    )
}

pub fn load_history_with_preview(
    log_path: &Path,
    cache_path: Option<&Path>,
    tmdb_api_key: Option<&str>,
    preview: Option<impl FnOnce(Vec<EnrichedEntry>)>,
) -> Result<EnrichedHistory, AppError> {
    load_history(
        log_path,
        cache_path,
        tmdb_api_key,
        preview,
        |cache, entries| cache.hydrate(entries.into_owned()),
    )
}

pub fn load_history_cards(
    log_path: &Path,
    cache_path: Option<&Path>,
    tmdb_api_key: Option<&str>,
    preview: impl FnOnce(Vec<HistoryCard>),
) -> Result<EnrichedHistory<HistoryCard>, AppError> {
    load_history(
        log_path,
        cache_path,
        tmdb_api_key,
        Some(preview),
        |cache, entries| group_history(&entries, cache),
    )
}

fn load_history<T>(
    log_path: &Path,
    cache_path: Option<&Path>,
    tmdb_api_key: Option<&str>,
    preview: Option<impl FnOnce(Vec<T>)>,
    project: impl Fn(&MovieCache, Cow<'_, [WatchEntry]>) -> Vec<T>,
) -> Result<EnrichedHistory<T>, AppError> {
    let cache_path = cache_path
        .map(PathBuf::from)
        .unwrap_or_else(|| default_cache_path(log_path));
    let entries = read_watch_log(log_path)?;
    let mut cache = MovieCache::load(&cache_path);
    let mut cache_warning = None;
    let mut metadata_interrupted = false;
    let client = tmdb_api_key
        .map(TmdbClient::new)
        .or_else(|| TmdbClient::from_env().ok());
    if let Some(client) = client {
        let jobs = cache.missing_titles(&entries);
        if !jobs.is_empty() {
            if let Some(preview) = preview {
                preview(project(&cache, Cow::Borrowed(&entries)));
            }
            let lookups = lookup_movies(&jobs, |title, year| client.best_match(title, year));
            metadata_interrupted = lookups.interrupted;
            if !lookups.matches.is_empty() {
                match MovieCache::update(&cache_path, |latest| latest.apply_lookups(&lookups)) {
                    Ok(latest) => cache = latest,
                    Err(error) => {
                        cache.apply_lookups(&lookups);
                        cache_warning = Some(error.to_string());
                    }
                }
            }
        }
    }

    Ok(EnrichedHistory {
        entries: project(&cache, Cow::Owned(entries)),
        cache_path,
        cache_warning,
        metadata_interrupted,
    })
}

pub fn default_log_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("GOO_LOG_PATH") {
        let path = PathBuf::from(path);
        if !path.as_os_str().is_empty() {
            return Some(path);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(base) = windows_appdata_dir() {
            let vlc = base.join("vlc");
            if vlc.exists() {
                return Some(vlc.join(".goo_watch_log.txt"));
            }
            return Some(base.join(".goo_watch_log.txt"));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let home = PathBuf::from(home);
            let candidates = [
                home.join(".local/share/vlc"),
                home.join(".config/vlc"),
                home.clone(),
            ];
            for base in candidates {
                if base.exists() {
                    return Some(base.join(".goo_watch_log.txt"));
                }
            }
            return Some(home.join(".goo_watch_log.txt"));
        }
    }

    None
}

#[cfg(target_os = "windows")]
pub fn windows_appdata_dir() -> Option<PathBuf> {
    std::env::var_os("GOO_APPDATA_DIR")
        .filter(|path| !path.is_empty())
        .or_else(|| std::env::var_os("APPDATA"))
        .map(PathBuf::from)
}

pub fn default_cache_path(log_path: &Path) -> PathBuf {
    log_path
        .parent()
        .map(|parent| parent.join(".goo_cache.json"))
        .unwrap_or_else(|| PathBuf::from(".goo_cache.json"))
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AppError::MissingLogPath => write!(f, "log path is missing"),
            AppError::Io(error) => write!(f, "io error: {error}"),
            AppError::Tmdb(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        AppError::Io(error)
    }
}

impl From<TmdbError> for AppError {
    fn from(error: TmdbError) -> Self {
        AppError::Tmdb(error)
    }
}
