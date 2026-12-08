use crate::tmdb::{TmdbClient, TmdbError, TmdbMovie, DEFAULT_POSTER_SIZE};
use crate::WatchEntry;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const LOOKUP_WORKERS: usize = 4;
const MISS_TTL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Clone, Serialize)]
pub struct EnrichedEntry {
    pub watched_at: Option<String>,
    pub raw_title: String,
    pub cleaned_title: String,
    pub release_year: Option<i32>,
    pub movie: Option<TmdbMovie>,
    pub tmdb_url: Option<String>,
    pub poster_url: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct MovieCache {
    entries: HashMap<String, Option<TmdbMovie>>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    misses: HashMap<String, u64>,
}

impl MovieCache {
    pub fn load(path: &Path) -> Self {
        let Ok(content) = std::fs::read_to_string(path) else {
            return Self::default();
        };
        let mut cache: Self = serde_json::from_str(&content).unwrap_or_default();
        // Legacy misses have no timestamps and should be retried.
        cache.entries.retain(|_, v| v.is_some());
        cache
    }

    pub fn store_manual(
        path: &Path,
        title: &str,
        year: Option<i32>,
        movie: TmdbMovie,
    ) -> io::Result<()> {
        Self::update(path, |cache| {
            cache.set_entry(title, year, movie);
            true
        })
        .map(|_| ())
    }

    pub fn set_entry(&mut self, title: &str, year: Option<i32>, movie: TmdbMovie) {
        let key = cache_key(title, year);
        self.misses.remove(&key);
        self.entries.insert(key, Some(movie));
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        let data = serde_json::to_string(self)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        let temporary = path.with_added_extension(format!("{}.tmp", std::process::id()));
        fs::write(&temporary, data)
            .and_then(|()| fs::rename(&temporary, path))
            .inspect_err(|_| {
                let _ = fs::remove_file(&temporary);
            })
    }

    pub(crate) fn update(
        path: &Path,
        apply: impl FnOnce(&mut MovieCache) -> bool,
    ) -> io::Result<Self> {
        // Lock a separate file so replacing the cache leaves the lock intact.
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_added_extension("lock"))?;
        lock.lock()?;
        let mut cache = Self::load(path);
        if apply(&mut cache) {
            cache.save(path)?;
        }
        Ok(cache)
    }

    pub(crate) fn hydrate(&self, entries: Vec<WatchEntry>) -> Vec<EnrichedEntry> {
        entries
            .into_iter()
            .map(|entry| {
                let key = cache_key(&entry.cleaned_title, entry.release_year);
                let movie = self.movie(&key).cloned();
                EnrichedEntry::from_watch(entry, movie)
            })
            .collect()
    }

    pub(crate) fn movie(&self, key: &str) -> Option<&TmdbMovie> {
        self.entries.get(key).and_then(Option::as_ref)
    }

    pub(crate) fn missing_titles<'a>(
        &self,
        entries: &'a [WatchEntry],
    ) -> Vec<MovieLookup<'a, String>> {
        let now = epoch_seconds();
        let mut seen = HashSet::new();
        entries
            .iter()
            .rev()
            .filter(|entry| !entry.cleaned_title.trim().is_empty())
            .filter_map(|entry| {
                let key = cache_key(&entry.cleaned_title, entry.release_year);
                if self.entries.contains_key(&key) || self.recent_miss(&key, now) {
                    return None;
                }
                seen.insert(key.clone()).then_some(MovieLookup {
                    key,
                    title: &entry.cleaned_title,
                    year: entry.release_year,
                })
            })
            .collect()
    }

    fn recent_miss(&self, key: &str, now: u64) -> bool {
        self.misses
            .get(key)
            .is_some_and(|&checked_at| now >= checked_at && now - checked_at < MISS_TTL.as_secs())
    }

    pub(crate) fn apply_lookups(&mut self, lookups: &MovieLookups<String>) -> bool {
        let now = epoch_seconds();
        let previous_misses = self.misses.len();
        self.misses.retain(|_, &mut checked_at| {
            now >= checked_at && now - checked_at < MISS_TTL.as_secs()
        });
        let mut changed = self.misses.len() != previous_misses;
        for (key, movie) in &lookups.matches {
            // A manual match may have been saved while requests were in flight.
            if self.entries.contains_key(key) {
                continue;
            }
            if let Some(movie) = movie {
                self.misses.remove(key);
                self.entries.insert(key.clone(), Some(movie.clone()));
            } else if !self.recent_miss(key, now) {
                self.misses.insert(key.clone(), now);
            } else {
                continue;
            }
            changed = true;
        }
        changed
    }
}

fn epoch_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub(crate) struct MovieLookup<'a, K> {
    pub(crate) key: K,
    pub(crate) title: &'a str,
    pub(crate) year: Option<i32>,
}

pub(crate) struct MovieLookups<K> {
    pub(crate) matches: Vec<(K, Option<TmdbMovie>)>,
    pub(crate) interrupted: bool,
}

pub(crate) fn lookup_movies<K: Clone + Send + Sync>(
    jobs: &[MovieLookup<'_, K>],
    lookup: impl Fn(&str, Option<i32>) -> Result<Option<TmdbMovie>, TmdbError> + Sync,
) -> MovieLookups<K> {
    let next_job = AtomicUsize::new(0);
    let interrupted = AtomicBool::new(false);
    let matches = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..LOOKUP_WORKERS.min(jobs.len()))
            .map(|_| {
                scope.spawn(|| {
                    let mut found = Vec::new();
                    while !interrupted.load(Ordering::Relaxed) {
                        let index = next_job.fetch_add(1, Ordering::Relaxed);
                        let Some(job) = jobs.get(index) else {
                            break;
                        };
                        match lookup(job.title, job.year) {
                            Ok(movie) => found.push((job.key.clone(), movie)),
                            Err(_) => {
                                interrupted.store(true, Ordering::Relaxed);
                                break;
                            }
                        }
                    }
                    found
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().expect("TMDB worker panicked"))
            .collect()
    });
    MovieLookups {
        matches,
        interrupted: interrupted.into_inner(),
    }
}

pub fn enrich_entries(
    entries: Vec<WatchEntry>,
    client: Option<&TmdbClient>,
    cache: &mut MovieCache,
) -> Result<Vec<EnrichedEntry>, TmdbError> {
    if let Some(client) = client {
        let lookups = lookup_movies(&cache.missing_titles(&entries), |title, year| {
            client.best_match(title, year)
        });
        cache.apply_lookups(&lookups);
    }
    Ok(cache.hydrate(entries))
}

pub(crate) fn cache_key(title: &str, year: Option<i32>) -> String {
    let mut key = title.trim().to_lowercase();
    if let Some(year) = year {
        key.push('|');
        key.push_str(&year.to_string());
    }
    key
}

impl EnrichedEntry {
    fn from_watch(entry: WatchEntry, movie: Option<TmdbMovie>) -> Self {
        let tmdb_url = movie.as_ref().map(|item| item.tmdb_url());
        let poster_url = movie
            .as_ref()
            .and_then(|item| item.poster_url(DEFAULT_POSTER_SIZE));
        Self {
            watched_at: entry.watched_at,
            raw_title: entry.raw_title,
            cleaned_title: entry.cleaned_title,
            release_year: entry.release_year,
            movie,
            tmdb_url,
            poster_url,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enriches_without_tmdb_client() {
        let entries = vec![WatchEntry {
            watched_at: Some("2026-01-01T00:00:00Z".to_string()),
            raw_title: "Possession.1981.mkv".to_string(),
            cleaned_title: "Possession".to_string(),
            release_year: Some(1981),
        }];
        let mut cache = MovieCache::default();
        let enriched = enrich_entries(entries, None, &mut cache).expect("enrich success");
        assert_eq!(enriched.len(), 1);
        assert_eq!(enriched[0].cleaned_title, "Possession");
        assert_eq!(enriched[0].poster_url, None);
        assert_eq!(enriched[0].tmdb_url, None);
        // Cache must NOT be polluted with negative entries when client is absent
        assert!(cache.entries.is_empty());
    }

    #[test]
    fn deduplicates_recent_rewatches_and_distinguishes_release_years() {
        let entries = [
            crate::parse_log_line("2026-01-01T00:00:00Z|Cure.1997.mkv").unwrap(),
            crate::parse_log_line("2026-01-02T00:00:00Z|Cure.2024.mkv").unwrap(),
            crate::parse_log_line("2026-01-03T00:00:00Z|cure.1997.mkv").unwrap(),
        ];
        let cache = MovieCache::default();
        let jobs = cache.missing_titles(&entries);
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].key, "cure|1997");
        assert_eq!(jobs[0].title, entries[2].cleaned_title);
        assert_eq!(jobs[1].key, "cure|2024");
    }

    #[test]
    fn reloads_timed_misses_and_preserves_concurrent_manual_links() -> io::Result<()> {
        let test_dir = std::env::temp_dir().join(format!(
            "goo-cache-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&test_dir)?;
        let cache_path = test_dir.join("cache.json");
        let movie = |id| TmdbMovie {
            id,
            title: "Cure".to_owned(),
            original_title: None,
            overview: None,
            release_date: None,
            poster_path: None,
        };
        fs::write(&cache_path, r#"{"entries":{"unknown":null}}"#)?;
        MovieCache::store_manual(&cache_path, "Cure", Some(1997), movie(1))?;
        MovieCache::update(&cache_path, |cache| {
            cache.apply_lookups(&MovieLookups {
                matches: vec![
                    ("cure|1997".into(), Some(movie(2))),
                    ("unknown".into(), None),
                ],
                interrupted: false,
            })
        })?;
        let mut cache = MovieCache::load(&cache_path);
        let entries = [
            crate::parse_log_line("Cure.1997.mkv").unwrap(),
            crate::parse_log_line("Unknown.mkv").unwrap(),
        ];
        assert_eq!(cache.entries["cure|1997"].as_ref().unwrap().id, 1);
        assert!(cache.missing_titles(&entries).is_empty());

        cache
            .misses
            .insert("unknown".into(), epoch_seconds() - MISS_TTL.as_secs());
        let jobs = cache.missing_titles(&entries);
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].key, "unknown");
        fs::remove_file(cache_path.with_added_extension("lock"))?;
        fs::remove_file(&cache_path)?;
        fs::remove_dir(test_dir)
    }

    #[test]
    fn stops_the_lookup_queue_after_a_provider_failure() {
        let entries: Vec<_> = (0..32)
            .map(|index| WatchEntry {
                watched_at: None,
                raw_title: String::new(),
                cleaned_title: format!("Film {index}"),
                release_year: None,
            })
            .collect();
        let cache = MovieCache::default();
        let attempts = AtomicUsize::new(0);
        let results = lookup_movies(&cache.missing_titles(&entries), |_, _| {
            attempts.fetch_add(1, Ordering::Relaxed);
            Err(TmdbError::MissingApiKey)
        });
        assert!(results.interrupted);
        assert!(results.matches.is_empty());
        assert!((1..=LOOKUP_WORKERS).contains(&attempts.into_inner()));
    }
}
