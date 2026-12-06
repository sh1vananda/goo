import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";

type Recommendation = {
  title: string;
  year: number;
  director: string;
  genres: string[];
  poster_url?: string | null;
  tmdb_url?: string | null;
};

type RecommendationRequest = {
  exclusionList: string[];
  aiProvider: "gemini" | "nim";
  geminiApiKey: string | null;
  nimApiKey: string | null;
  nimModel: string | null;
  tmdbApiKey: string | null;
  fetchMetadata: boolean;
};

const STORAGE_KEY = "goo_recommendations";
const normalizedTitle = (title: string) => title.trim().toLowerCase();
export const recommendationKey = ({ title, year }: Recommendation) => `${normalizedTitle(title)}|${year}`;

function loadRecommendations(): Recommendation[] {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((item) =>
      typeof item?.title === "string" && typeof item.year === "number",
    ) : [];
  } catch {
    return [];
  }
}

export function useRecommendations() {
  const [recommendations, setRecommendations] = useState(loadRecommendations);
  const [stage, setStage] = useState<"idle" | "generating" | "metadata">("idle");
  const [error, setError] = useState<string | null>(null);
  const active = useRef<{ dismissed: Set<string> } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(recommendations));
    } catch {
      // Keep the current session usable when storage is unavailable.
    }
  }, [recommendations]);

  useEffect(() => () => { active.current = null; }, []);

  async function refresh({ tmdbApiKey, fetchMetadata, ...generation }: RecommendationRequest) {
    if (active.current) return;
    const request = { dismissed: new Set<string>() };
    active.current = request;
    setError(null);
    setStage("generating");
    try {
      const generated = await invoke<Recommendation[]>("get_recommendations", generation);
      if (active.current !== request) return;
      const knownMetadata = new Map(recommendations.map((film) => [recommendationKey(film), film]));
      const visible = generated
        .filter(({ title }) => !request.dismissed.has(normalizedTitle(title)))
        .map((film) => {
          const known = knownMetadata.get(recommendationKey(film));
          return known ? { ...film, poster_url: known.poster_url, tmdb_url: known.tmdb_url } : film;
        });
      setRecommendations(visible);
      if (!fetchMetadata) return;
      const missingMetadata = visible.filter((film) => !film.tmdb_url && !film.poster_url);
      if (missingMetadata.length === 0) return;

      setStage("metadata");
      try {
        const enriched = await invoke<Recommendation[]>("enrich_recommendations", {
          recommendations: missingMetadata,
          tmdbApiKey,
        });
        if (active.current !== request) return;
        const metadata = new Map(enriched.map((film) => [recommendationKey(film), film]));
        setRecommendations((current) => current.map((film) => metadata.get(recommendationKey(film)) ?? film));
      } catch {
        // Generated films and their search links are already available.
      }
    } catch (error) {
      if (active.current === request) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (active.current === request) {
        active.current = null;
        setStage("idle");
      }
    }
  }

  function dismiss(title: string) {
    const normalized = normalizedTitle(title);
    active.current?.dismissed.add(normalized);
    setRecommendations((current) => current.filter((film) => normalizedTitle(film.title) !== normalized));
  }

  return { recommendations, stage, error, refresh, dismiss };
}
