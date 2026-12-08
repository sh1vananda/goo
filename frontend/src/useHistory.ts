import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";

export type HistoryCard = {
  key: string;
  cleaned_title: string;
  release_year: number | null;
  display_title: string;
  display_year: number | null;
  watched_at: string | null;
  tmdb_id: number | null;
  tmdb_url: string | null;
  poster_url: string | null;
};

type HistorySettings = {
  logPath: string | null;
  cachePath: string | null;
  tmdbApiKey: string | null;
};

type HistoryPayload = {
  entries: HistoryCard[];
  cache_warning?: string | null;
  metadata_interrupted: boolean;
};

export function useHistory() {
  const [entries, setEntries] = useState<HistoryCard[]>([]);
  const [status, setStatus] = useState<"loading" | "metadata" | "idle" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [cacheWarning, setCacheWarning] = useState<string | null>(null);
  const [metadataInterrupted, setMetadataInterrupted] = useState(false);
  const activeRequest = useRef<HistorySettings | null>(null);
  const displayedSettings = useRef<HistorySettings | null>(null);

  useEffect(() => () => { activeRequest.current = null; }, []);

  async function refresh(settings: HistorySettings) {
    const request = { ...settings };
    activeRequest.current = request;
    setStatus("loading");
    setError(null);
    setCacheWarning(null);
    setMetadataInterrupted(false);

    const showEntries = (incoming: HistoryCard[]) => {
      displayedSettings.current = settings;
      setEntries(incoming);
    };
    const preview = new Channel<HistoryCard[]>();
    preview.onmessage = (incoming) => {
      if (activeRequest.current !== request) return;
      showEntries(incoming);
      setStatus("metadata");
    };

    try {
      const payload = await invoke<HistoryPayload>("load_history", { ...settings, preview });
      if (activeRequest.current !== request) return;
      showEntries(payload.entries);
      setCacheWarning(payload.cache_warning ?? null);
      setMetadataInterrupted(payload.metadata_interrupted);
      setStatus("idle");
    } catch (error) {
      if (activeRequest.current !== request) return;
      setError(error instanceof Error ? error.message : String(error));
      setStatus("error");
    } finally {
      if (activeRequest.current === request) activeRequest.current = null;
    }
  }

  function refreshAfterManualMatch(settings: HistorySettings) {
    const current = activeRequest.current ?? displayedSettings.current;
    if (current?.logPath === settings.logPath && current.cachePath === settings.cachePath) {
      return refresh(current);
    }
  }

  return { entries, status, error, cacheWarning, metadataInterrupted, refresh, refreshAfterManualMatch };
}
