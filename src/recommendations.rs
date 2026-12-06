use crate::enrich::{lookup_movies, MovieLookup};
use crate::tmdb::{TmdbClient, DEFAULT_POSTER_SIZE};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Serialize, Deserialize)]
pub struct Recommendation {
    pub title: String,
    pub year: u32,
    pub director: String,
    pub genres: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct EnrichedRecommendation {
    #[serde(flatten)]
    pub rec: Recommendation,
    pub poster_url: Option<String>,
    pub tmdb_url: Option<String>,
}

pub(crate) const MAX_RECOMMENDATIONS: usize = 5;

pub(crate) fn filter_recommendations(
    recommendations: &mut Vec<Recommendation>,
    exclusions: Vec<String>,
) {
    let mut seen: HashSet<_> = exclusions
        .into_iter()
        .map(|title| title.trim().to_lowercase())
        .collect();
    recommendations.retain(|rec| {
        let title = rec.title.trim().to_lowercase();
        !title.is_empty() && seen.insert(title)
    });
    recommendations.truncate(MAX_RECOMMENDATIONS);
}

pub fn enrich_recommendations(
    recommendations: Vec<Recommendation>,
    client: Option<&TmdbClient>,
) -> Vec<EnrichedRecommendation> {
    let mut enriched: Vec<_> = recommendations
        .into_iter()
        .take(MAX_RECOMMENDATIONS)
        .map(|rec| EnrichedRecommendation {
            rec,
            poster_url: None,
            tmdb_url: None,
        })
        .collect();
    if let Some(client) = client {
        let jobs: Vec<_> = enriched
            .iter()
            .enumerate()
            .map(|(key, item)| MovieLookup {
                key,
                title: &item.rec.title,
                year: i32::try_from(item.rec.year).ok(),
            })
            .collect();
        let lookups = lookup_movies(&jobs, |title, year| client.best_match(title, year));
        for (index, movie) in lookups.matches {
            if let Some(movie) = movie {
                enriched[index].poster_url = movie.poster_url(DEFAULT_POSTER_SIZE);
                enriched[index].tmdb_url = Some(movie.tmdb_url());
            }
        }
    }
    enriched
}

#[cfg(test)]
mod tests {
    use super::*;

    fn film(title: &str) -> Recommendation {
        Recommendation {
            title: title.into(),
            year: 1997,
            director: String::new(),
            genres: Vec::new(),
        }
    }

    #[test]
    fn keeps_provider_order_and_removes_excluded_and_duplicate_titles() {
        let mut picks = [
            "Watched",
            "Cure",
            " cure ",
            "",
            "Pulse",
            "Audition",
            "Ring",
            "Dark Water",
            "Noroi",
        ]
        .into_iter()
        .map(film)
        .collect();
        filter_recommendations(&mut picks, vec![" watched ".into()]);
        let titles: Vec<_> = picks.iter().map(|pick| pick.title.as_str()).collect();
        assert_eq!(titles, ["Cure", "Pulse", "Audition", "Ring", "Dark Water"]);
    }

    #[test]
    fn preserves_recommendations_when_tmdb_is_unavailable() {
        let picks = enrich_recommendations(vec![film("Cure"), film("Pulse")], None);
        assert_eq!(picks.len(), 2);
        assert_eq!(picks[0].rec.title, "Cure");
        assert_eq!(picks[1].rec.title, "Pulse");
        assert!(picks
            .iter()
            .all(|pick| pick.poster_url.is_none() && pick.tmdb_url.is_none()));
    }
}
