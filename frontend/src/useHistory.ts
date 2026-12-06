import { Channel, invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { entryKey, type EnrichedEntry } from "./history";

type HistorySettings = {
  logPath: string | null;
  cachePath: string | null;
  tmdbApiKey: string | null;
};

type HistoryPayload = {
  entries: EnrichedEntry[];
  cache_warning?: string | null;
  metadata_interrupted: boolean;
};

type HistoryRequest = {
  settings: HistorySettings;
  manualMatches: Map<string, EnrichedEntry>;
};

function applyMatch(entry: EnrichedEntry, match: EnrichedEntry): EnrichedEntry {
  return { ...entry, movie: match.movie, poster_url: match.poster_url, tmdb_url: match.tmdb_url };
}

export function useHistory() {
  const [entries, setEntries] = useState<EnrichedEntry[]>([]);
  const [status, setStatus] = useState<"loading" | "metadata" | "idle" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [cacheWarning, setCacheWarning] = useState<string | null>(null);
  const [metadataInterrupted, setMetadataInterrupted] = useState(false);
  const activeRequest = useRef<HistoryRequest | null>(null);
  const displayedSettings = useRef<HistorySettings | null>(null);

  useEffect(() => () => { activeRequest.current = null; }, []);

  async function refresh(settings: HistorySettings) {
    const request: HistoryRequest = { settings, manualMatches: new Map() };
    activeRequest.current = request;
    setStatus("loading");
    setError(null);
    setCacheWarning(null);
    setMetadataInterrupted(false);

    const showEntries = (incoming: EnrichedEntry[]) => {
      displayedSettings.current = settings;
      setEntries(request.manualMatches.size === 0 ? incoming : incoming.map((entry) => {
        const match = request.manualMatches.get(entryKey(entry));
        return match ? applyMatch(entry, match) : entry;
      }));
    };
    const preview = new Channel<EnrichedEntry[]>();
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

  function updateManualMatch(match: EnrichedEntry, settings: Pick<HistorySettings, "logPath" | "cachePath">) {
    const isSameHistory = (other: HistorySettings | null) =>
      other?.logPath === settings.logPath && other?.cachePath === settings.cachePath;
    const key = entryKey(match);
    const request = activeRequest.current;
    if (request && isSameHistory(request.settings)) {
      request.manualMatches.set(key, match);
    }
    if (isSameHistory(displayedSettings.current)) {
      setEntries((previous) => previous.map((entry) => entryKey(entry) === key ? applyMatch(entry, match) : entry));
    }
  }

  return { entries, status, error, cacheWarning, metadataInterrupted, refresh, updateManualMatch };
}
