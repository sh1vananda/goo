use crate::recommendations::{
    enrich_recommendations, filter_recommendations, EnrichedRecommendation, Recommendation,
};
use crate::tmdb::TmdbClient;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const GEMINI_INTERACTIONS_URL: &str =
    "https://generativelanguage.googleapis.com/v1beta/interactions";
const GEMINI_MODEL: &str = "gemini-4-hydrogen";
const API_REVISION: &str = "2026-05-20";

fn interaction_request(prompt: String) -> Value {
    json!({
        "model": GEMINI_MODEL,
        "input": prompt,
        "store": false,
        "response_format": {
            "type": "text",
            "mime_type": "application/json",
            "schema": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string" },
                        "year": { "type": "integer" },
                        "director": { "type": "string" },
                        "genres": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["title", "year", "director", "genres"]
                }
            }
        }
    })
}

#[derive(Debug, Deserialize)]
struct GeminiInteractionResponse {
    status: String,
    #[serde(default)]
    steps: Vec<InteractionStep>,
}

#[derive(Debug, Deserialize)]
struct InteractionStep {
    #[serde(rename = "type")]
    step_type: String,
    #[serde(default)]
    content: Value,
}

pub fn get_recommendations(
    api_key: &str,
    exclusion_list: Vec<String>,
    tmdb_client: Option<&TmdbClient>,
) -> Result<Vec<EnrichedRecommendation>, String> {
    let recommendations = generate_recommendations(api_key, exclusion_list)?;
    Ok(enrich_recommendations(recommendations, tmdb_client))
}

pub fn generate_recommendations(
    api_key: &str,
    exclusion_list: Vec<String>,
) -> Result<Vec<Recommendation>, String> {
    let exclusion_str = json!(exclusion_list);

    let prompt = format!(
        r#"You are a cinema curator specializing in psychologically devastating, formally audacious, and transgressive cinema. Your mandate is to surface films that explore existential dread, moral decay, and the grotesque with uncompromising vision.

### Guidelines:
- Favor cinema that is existentially harrowing, formally daring, or viscerally disturbing — think Haneke's cold cruelty, Żuławski's hysteria, Noé's sensory assault, Lanthimos' deadpan absurdism, Lynch's uncanny dread, Tsukamoto's body horror.
- Seek out: existential horror, body horror, transgressive drama, psychological thrillers with nihilistic undertones, and works that prioritize unease over entertainment.
- Avoid mainstream blockbusters, prestige Oscar bait, and any film that could be described as "uplifting" or "life-affirming."
- Be diverse across decades, countries, and languages — but always within the realm of dark, psychologically intense, and formally daring cinema. A cheerful film is never acceptable regardless of its origin.
- Surprise the user. Dig into cult oddities, forgotten gems, international rarities, and films that have slipped through the cracks of mainstream arthouse discourse. Avoid anything that appears on standard "best horror" or "best arthouse" lists.
- Prioritize films with a palpable sense of unease, moral ambiguity, and atmospheric dread — whether through stark realism, surrealism, or transgressive imagery.

### User's Watch History (ANALYZE for taste, but NEVER recommend any of these):
{exclusions}

Study the titles above with care. Identify recurring patterns in directors, themes, and stylistic signatures — look specifically for: clinical detachment, ritualistic behavior, the grotesque, the uncanny, bodily violation, societal decay, and the dissolution of the self. Use these throughlines to guide your picks toward films the user would love but has not yet discovered. You MUST NOT recommend any title from this list. This is a hard constraint.

### Output format:
- Return ONLY a valid JSON array with EXACTLY 5 objects. No other text.
- Schema: [{{"title": string, "year": number, "director": string, "genres": string[]}}]
- Genres must be specific and tonally precise (e.g. "Existential Dread", "Body Horror", "Transgressive Drama", "Psychological Collapse", "Arthouse Extreme", "Surrealist Horror", "Neo-Noir", "Nihilistic Realism").
- Every film must be real and verifiable.

Curate 5 films from the darkest, most formally daring corners of world cinema that I have not yet seen. Prioritize the obscure, the transgressive, and the genuinely unsettling. Return ONLY the JSON array."#,
        exclusions = exclusion_str,
    );

    let mut recommendations = request_recommendations(api_key, prompt, Duration::from_secs(60))?;
    filter_recommendations(&mut recommendations, exclusion_list);
    if recommendations.is_empty() {
        return Err("Gemini returned no new film titles. Try refreshing recommendations.".into());
    }
    Ok(recommendations)
}

pub fn test_model(api_key: &str) -> Result<String, String> {
    let recommendations = request_recommendations(
        api_key,
        "Return exactly one film in the requested JSON format. Use Cure (1997), directed by Kiyoshi Kurosawa, with genre Horror.".into(),
        Duration::from_secs(20),
    )?;
    if !recommendations
        .iter()
        .any(|film| film.title.eq_ignore_ascii_case("Cure") && film.year == 1997)
    {
        return Err("Gemini responded, but the film did not match the connection test.".into());
    }
    Ok(format!(
        "{GEMINI_MODEL} returned a valid film recommendation."
    ))
}

fn request_recommendations(
    api_key: &str,
    prompt: String,
    timeout: Duration,
) -> Result<Vec<Recommendation>, String> {
    let response = ureq::post(GEMINI_INTERACTIONS_URL)
        .set("x-goog-api-key", api_key)
        .set("Api-Revision", API_REVISION)
        .set("Content-Type", "application/json")
        .timeout(timeout)
        .send_json(interaction_request(prompt));

    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(400, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            if body.contains("API_KEY_INVALID") || body.contains("API key not valid") {
                return Err("Gemini request failed: Invalid API key. Please check your Gemini API key in Settings or via GEMINI_API_KEY.".to_string());
            } else {
                return Err(format!(
                    "Gemini rejected the request for {GEMINI_MODEL} (HTTP 400)."
                ));
            }
        }
        Err(ureq::Error::Status(code @ (401 | 403), _)) => {
            return Err(format!("Gemini denied access (HTTP {code}). Check your key and project access in Google AI Studio."));
        }
        Err(ureq::Error::Status(429, _)) => {
            return Err("Gemini request failed: status code 429 (Rate limit or quota exceeded). Please wait a moment or check your Google AI Studio quota.".to_string());
        }
        Err(ureq::Error::Status(404, _)) => {
            return Err(format!("Gemini could not find {GEMINI_MODEL} on the Interactions API (HTTP 404). Check model availability for your Google AI project."));
        }
        Err(ureq::Error::Status(code, _)) => {
            return Err(format!("Gemini request failed (HTTP {code})."));
        }
        Err(ureq::Error::Transport(_)) => {
            return Err("Could not reach Gemini or the request timed out. Check your connection and try again.".to_string());
        }
    };

    let interaction = response
        .into_json()
        .map_err(|_| "Gemini returned an unreadable interaction response.".to_string())?;
    parse_recommendations(interaction)
}

fn parse_recommendations(
    response: GeminiInteractionResponse,
) -> Result<Vec<Recommendation>, String> {
    match response.status.as_str() {
        "completed" => {}
        "incomplete" => {
            return Err(
                "Gemini stopped before completing the recommendations. Try refreshing.".into(),
            );
        }
        _ => return Err("Gemini could not complete the recommendations. Try refreshing.".into()),
    }

    let output: String = response
        .steps
        .iter()
        .filter(|step| step.step_type == "model_output")
        .filter_map(|step| step.content.as_array())
        .flatten()
        .filter(|part| part["type"].as_str() == Some("text"))
        .filter_map(|part| part["text"].as_str())
        .collect();

    if output.trim().is_empty() {
        return Err("Gemini returned no recommendation text. Try refreshing.".into());
    }

    serde_json::from_str(&output).map_err(|_| {
        "Gemini returned recommendations in an unexpected format. Try refreshing.".into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_hydrogen_with_structured_json() {
        let request = interaction_request("Recommend films.".into());
        assert_eq!(request["model"], "gemini-4-hydrogen");
        assert_eq!(request["input"], "Recommend films.");
        assert_eq!(request["store"], false);
        assert_eq!(request["response_format"]["mime_type"], "application/json");
        assert_eq!(request["response_format"]["schema"]["type"], "array");
    }

    #[test]
    fn parses_only_text_from_interactions_model_output() {
        let response = serde_json::from_value(json!({
            "status": "completed",
            "steps": [
                { "type": "thought", "content": [{"type": "text", "text": "Ignore this."}] },
                { "type": "user_input", "content": "Recommend films." },
                { "type": "model_output", "content": [
                    { "type": "image", "text": "Ignore this too." },
                    { "type": "text", "text": "[{\"title\":\"Cure\",\"year\":1997," },
                    { "type": "text", "text": "\"director\":\"Kiyoshi Kurosawa\",\"genres\":[\"Horror\"]}]" }
                ]}
            ]
        })).unwrap();

        let recommendations = parse_recommendations(response).unwrap();
        assert_eq!(recommendations.len(), 1);
        assert_eq!(recommendations[0].title, "Cure");
        assert_eq!(recommendations[0].year, 1997);
    }

    #[test]
    fn reports_incomplete_interactions_before_parsing_partial_text() {
        let response = serde_json::from_value(json!({
            "status": "incomplete",
            "steps": [{ "type": "model_output", "content": [{ "type": "text", "text": "[" }] }]
        }))
        .unwrap();

        assert!(parse_recommendations(response)
            .unwrap_err()
            .contains("stopped before completing"));
    }
}
