use crate::enrich::{cache_key, MovieCache};
use crate::tmdb::DEFAULT_POSTER_SIZE;
use crate::WatchEntry;
use chrono::{DateTime, NaiveDate};
use serde::Serialize;
use std::collections::hash_map::Entry;
use std::collections::HashMap;

#[derive(Debug, Serialize)]
pub struct HistoryCard {
    pub key: String,
    pub cleaned_title: String,
    pub release_year: Option<i32>,
    pub display_title: String,
    pub display_year: Option<i32>,
    pub watched_at: Option<String>,
    pub tmdb_id: Option<u32>,
    pub tmdb_url: Option<String>,
    pub poster_url: Option<String>,
}

pub(crate) fn group_history(entries: &[WatchEntry], cache: &MovieCache) -> Vec<HistoryCard> {
    let mut groups = HashMap::new();
    let mut cards: Vec<HistoryCard> = Vec::new();

    // Keep the most recently logged record for card identity and metadata.
    for entry in entries.iter().rev() {
        let mut key = cache_key(&entry.cleaned_title, entry.release_year);
        let movie = cache.movie(&key);
        let movie_year = movie
            .and_then(|movie| movie.release_date.as_deref())
            .and_then(|date| date.get(..4))
            .filter(|year| year.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|year| year.parse().ok());
        let display_year = entry.release_year.or(movie_year);
        if entry.release_year.is_none() {
            key.push('|');
            if let Some(year) = display_year {
                key.push_str(&year.to_string());
            }
        }

        let watched_at = entry.watched_at.as_deref().filter(|date| !date.is_empty());
        let watch_time = watched_at.and_then(timestamp);
        match groups.entry(key) {
            Entry::Vacant(group) => {
                cards.push(HistoryCard {
                    key: group.key().clone(),
                    cleaned_title: entry.cleaned_title.clone(),
                    release_year: entry.release_year,
                    display_title: movie
                        .map_or_else(|| entry.cleaned_title.clone(), |movie| movie.title.clone()),
                    display_year,
                    watched_at: watched_at.map(str::to_owned),
                    tmdb_id: movie.map(|movie| movie.id),
                    tmdb_url: movie.map(|movie| movie.tmdb_url()),
                    poster_url: movie.and_then(|movie| movie.poster_url(DEFAULT_POSTER_SIZE)),
                });
                group.insert((cards.len() - 1, watch_time));
            }
            Entry::Occupied(mut group) => {
                let (index, best_time) = group.get_mut();
                let card = &mut cards[*index];
                if card.watched_at.is_none()
                    || watch_time.is_some_and(|time| best_time.is_none_or(|best| time > best))
                {
                    card.watched_at = watched_at.map(str::to_owned);
                    *best_time = watch_time;
                }
            }
        }
    }

    cards
}

fn timestamp(date: &str) -> Option<i64> {
    if let Ok(date_time) = DateTime::parse_from_rfc3339(date) {
        return Some(date_time.timestamp_millis());
    }
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .ok()
        .and_then(|date| date.and_hms_opt(0, 0, 0))
        .map(|date| date.and_utc().timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tmdb::TmdbMovie;

    fn parse(lines: &[&str]) -> Vec<WatchEntry> {
        lines
            .iter()
            .map(|line| crate::parse_log_line(line).unwrap())
            .collect()
    }

    #[test]
    fn groups_rewatches_by_release_and_uses_the_latest_instant() {
        let entries = parse(&[
            "2026-01-02T03:00:00Z|Cure.1997.mkv",
            "2026-01-03T00:00:00Z|Cure.2024.mkv",
            "2026-01-02T05:00:00+03:00|cure.1997.mkv",
        ]);
        let cards = group_history(&entries, &MovieCache::default());
        assert_eq!(cards.len(), 2);
        assert_eq!(cards[0].key, "cure|1997");
        assert_eq!(cards[0].cleaned_title, "cure");
        assert_eq!(cards[0].watched_at.as_deref(), Some("2026-01-02T03:00:00Z"));
        assert_eq!(cards[1].key, "cure|2024");
    }

    #[test]
    fn metadata_year_groups_old_logs_without_changing_their_lookup_identity() {
        let entries = parse(&["2026-05-01|Cure.1997.mkv", "unknown date|Cure.mkv"]);
        let mut cache = MovieCache::default();
        assert_eq!(group_history(&entries, &cache).len(), 2);

        cache.set_entry(
            "Cure",
            None,
            TmdbMovie {
                id: 42,
                title: "Cure".to_owned(),
                original_title: None,
                overview: None,
                release_date: Some("1997-01-01".to_owned()),
                poster_path: None,
            },
        );

        let cards = group_history(&entries, &cache);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].key, "cure|1997");
        assert_eq!(cards[0].release_year, None);
        assert_eq!(cards[0].display_year, Some(1997));
        assert_eq!(cards[0].tmdb_id, Some(42));
        assert_eq!(cards[0].watched_at.as_deref(), Some("2026-05-01"));
    }
}
