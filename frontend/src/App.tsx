import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { groupHistory, releaseYear, type EnrichedEntry } from "./history";
import { useHistory } from "./useHistory";
import { recommendationKey, useRecommendations } from "./useRecommendations";

type AppSettings = {
  log_path?: string | null;
  cache_path?: string | null;
  tmdb_key_present?: boolean | null;
  nim_key_present?: boolean | null;
  gemini_key_present?: boolean | null;
  ai_provider?: string | null;
  nim_model?: string | null;
  manual_exclusions?: string[] | null;
};

type SettingsInput = {
  log_path?: string | null;
  cache_path?: string | null;
  tmdb_api_key?: string | null;
  nim_api_key?: string | null;
  gemini_api_key?: string | null;
  ai_provider?: string | null;
  nim_model?: string | null;
  manual_exclusions?: string[] | null;
};

const watchDateFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
});

function formatDate(value?: string | null) {
  if (!value) {
    return "Date unknown";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return watchDateFormat.format(parsed);
}

function normalizeSetting(value: string | null | undefined) {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function loadManualExclusions(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem("goo_manual_exclusions") ?? "[]");
    return Array.isArray(saved) ? saved.filter((value) => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function resolveSetting(
  override: Partial<AppSettings> | undefined,
  key: keyof AppSettings,
  fallback: string
) {
  if (override && key in override) {
    const value = override[key];
    return typeof value === "string" ? value : "";
  }
  return fallback;
}

async function openExternalLink(url: string) {
  try {
    await invoke("open_url", { url });
  } catch (err) {
    console.error("Failed to open URL via backend command:", err);
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export default function App() {
  const { entries, status, cacheWarning, metadataInterrupted, error: historyError, refresh, updateManualMatch } = useHistory();
  const [error, setError] = useState<string | null>(null);
  const [logPath, setLogPath] = useState("");
  const [cachePath, setCachePath] = useState("");
  const [tmdbApiKey, setTmdbApiKey] = useState("");
  const [tmdbKeyPresent, setTmdbKeyPresent] = useState(false);
  const [nimApiKey, setNimApiKey] = useState("");
  const [nimKeyPresent, setNimKeyPresent] = useState(false);
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [geminiKeyPresent, setGeminiKeyPresent] = useState(false);
  const [aiProvider, setAiProvider] = useState<"gemini" | "nim">("gemini");
  const [nimModel, setNimModel] = useState("google/diffusiongemma-26b-a4b-it");
  const [testingModel, setTestingModel] = useState(false);
  const [modelTestStatus, setModelTestStatus] = useState<{ success: boolean; message: string } | null>(null);
  const modelTestRequest = useRef(0);
  const [showSettings, setShowSettings] = useState(false);
  const [showRecsModal, setShowRecsModal] = useState(false);
  const [busyAction, setBusyAction] = useState<"delete-log" | "delete-entry" | null>(null);
  const { recommendations, stage: recommendationStage, error: recommendationsError,
    refresh: refreshRecommendations, dismiss: dismissRecommendation } = useRecommendations();
  const [activeMenuKey, setActiveMenuKey] = useState<string | null>(null);

  useEffect(() => {
    if (!activeMenuKey) return;
    const handleClickOutside = () => setActiveMenuKey(null);
    window.addEventListener("click", handleClickOutside);
    return () => window.removeEventListener("click", handleClickOutside);
  }, [activeMenuKey]);
  const [manualExclusions, setManualExclusions] = useState(loadManualExclusions);
  const [rawExclusionText, setRawExclusionText] = useState(manualExclusions.join(", "));

  // Sync raw text when manual exclusions change from external actions (like marking as watched)
  useEffect(() => {
    const joined = manualExclusions.join(", ");
    // Only update if the parsed content is different to avoid cursor jumps
    const currentTitles = rawExclusionText.split(",").map(t => t.trim()).filter(t => t !== "");
    if (JSON.stringify(currentTitles) !== JSON.stringify(manualExclusions)) {
      setRawExclusionText(joined);
    }
  }, [manualExclusions]);


  const buildSettingsPayload = (overrides?: Partial<AppSettings>): SettingsInput => ({
    log_path: normalizeSetting(resolveSetting(overrides, "log_path", logPath)),
    cache_path: normalizeSetting(resolveSetting(overrides, "cache_path", cachePath)),
    tmdb_api_key: normalizeSetting(tmdbApiKey),
    nim_api_key: normalizeSetting(nimApiKey),
    gemini_api_key: normalizeSetting(geminiApiKey),
    ai_provider: aiProvider,
    nim_model: normalizeSetting(nimModel) || "google/diffusiongemma-26b-a4b-it",
    manual_exclusions: overrides?.manual_exclusions !== undefined ? overrides.manual_exclusions : manualExclusions,
  });

  const saveExclusions = async (exclusions: string[], settings?: AppSettings) => {
    try {
      await invoke("save_settings", {
        settings: {
          log_path: normalizeSetting(resolveSetting(settings, "log_path", logPath)),
          cache_path: normalizeSetting(resolveSetting(settings, "cache_path", cachePath)),
          manual_exclusions: exclusions,
        },
      });
    } catch {
      // ignore backend save failures
    }
  };

  const saveSettings = async () => {
    const payload = buildSettingsPayload();
    await invoke("save_settings", { settings: payload });
  };

  const loadHistory = (overrides?: Partial<AppSettings>) => {
    setError(null);
    return refresh({
      logPath: normalizeSetting(resolveSetting(overrides, "log_path", logPath)),
      cachePath: normalizeSetting(resolveSetting(overrides, "cache_path", cachePath)),
      tmdbApiKey: normalizeSetting(tmdbApiKey),
    });
  };

  const getRecommendations = () => {
    const exclusionList = Array.from(new Set([...entries.map(e => e.cleaned_title), ...manualExclusions]));
    const tmdbKey = normalizeSetting(tmdbApiKey);
    return refreshRecommendations({
      exclusionList,
      aiProvider,
      geminiApiKey: normalizeSetting(geminiApiKey),
      nimApiKey: normalizeSetting(nimApiKey),
      nimModel: normalizeSetting(nimModel),
      tmdbApiKey: tmdbKey,
      fetchMetadata: Boolean(tmdbKey || tmdbKeyPresent),
    });
  };

  const clearModelTest = () => {
    modelTestRequest.current += 1;
    setTestingModel(false);
    setModelTestStatus(null);
  };

  const testModel = async () => {
    const request = ++modelTestRequest.current;
    setTestingModel(true);
    setModelTestStatus(null);
    try {
      const message = aiProvider === "gemini"
        ? await invoke<string>("test_gemini_model", { apiKey: normalizeSetting(geminiApiKey) })
        : await invoke<string>("test_nim_model", {
          apiKey: normalizeSetting(nimApiKey),
          model: nimModel.trim(),
        });
      if (request === modelTestRequest.current) setModelTestStatus({ success: true, message });
    } catch (error) {
      if (request === modelTestRequest.current) {
        setModelTestStatus({ success: false, message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      if (request === modelTestRequest.current) setTestingModel(false);
    }
  };

  const addExclusion = (title: string) => {
    const updated = Array.from(new Set([...manualExclusions, title]));
    setManualExclusions(updated);
    localStorage.setItem("goo_manual_exclusions", JSON.stringify(updated));
    void saveExclusions(updated);
  };

  const handleManualLink = async (entry: EnrichedEntry) => {
    const input = window.prompt(
      `Link TMDB ID for "${entry.cleaned_title}":\nEnter a TMDB ID (e.g. 414419) or URL (e.g. https://www.themoviedb.org/movie/414419):`,
      entry.movie?.id ? String(entry.movie.id) : ""
    );
    if (!input || !input.trim()) return;

    const match = input.match(/(?:movie\/)?(\d+)/);
    if (!match) {
      window.alert("Please enter a valid numerical TMDB ID or TMDB movie URL.");
      return;
    }
    const tmdbId = parseInt(match[1], 10);
    if (isNaN(tmdbId)) return;

    try {
      const paths = { logPath: normalizeSetting(logPath), cachePath: normalizeSetting(cachePath) };
      const updated = await invoke<EnrichedEntry>("set_manual_tmdb_id", {
        ...paths,
        cleanedTitle: entry.cleaned_title,
        releaseYear: entry.release_year ?? null,
        tmdbId,
        tmdbApiKey: normalizeSetting(tmdbApiKey) || null,
      });

      updateManualMatch(updated, paths);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      window.alert(`Failed to link TMDB ID: ${msg}`);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      try {
        const settings = await invoke<AppSettings>("load_settings");
        if (cancelled) return;
        setLogPath(settings.log_path ?? "");
        setCachePath(settings.cache_path ?? "");
        setTmdbKeyPresent(Boolean(settings.tmdb_key_present));
        setNimKeyPresent(Boolean(settings.nim_key_present));
        setGeminiKeyPresent(Boolean(settings.gemini_key_present));
        setAiProvider(settings.ai_provider === "nim" ? "nim" : "gemini");
        if (settings.nim_model) {
          setNimModel(settings.nim_model);
        }
        setTmdbApiKey("");
        setNimApiKey("");
        setGeminiApiKey("");

        const backendExclusions = Array.isArray(settings.manual_exclusions) ? settings.manual_exclusions : [];
        const localExclusions = loadManualExclusions();
        const merged = Array.from(new Set([...backendExclusions, ...localExclusions]));
        if (merged.length > 0) {
          setManualExclusions(merged);
          setRawExclusionText(merged.join(", "));
          localStorage.setItem("goo_manual_exclusions", JSON.stringify(merged));
          if (backendExclusions.length !== merged.length) {
            void saveExclusions(merged, settings);
          }
        }

        await loadHistory(settings);
      } catch {
        if (!cancelled) await loadHistory();
      }
    };
    void init();
    return () => { cancelled = true; };
  }, []);

  const items = useMemo(() => groupHistory(entries), [entries]);
  const refreshingHistory = status === "loading" || status === "metadata";
  const visibleError = error ?? historyError;

  return (
    <div className="page">
      <header className="header">
        <div className="title-block">
          <h1>GOO</h1>
          <p className="subtitle">Watch history</p>
        </div>
        <div className="header-actions">
          <button
            className="icon-button"
            onClick={() => setShowRecsModal(true)}
            title="Curator Recommendations"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </button>
          <button
            className="icon-button"
            onClick={() => setShowSettings(true)}
            title="Settings"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <circle cx="12" cy="5" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="12" cy="19" r="2" />
            </svg>
          </button>
          <button
            className="icon-button"
            onClick={() => loadHistory()}
            disabled={refreshingHistory}
            title="Refresh History"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className={refreshingHistory ? "spin" : ""}
            >
              <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2" />
            </svg>
          </button>
        </div>
      </header>

      {showSettings && (
        <div className="modal-overlay" onClick={() => setShowSettings(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Settings</h2>
              <button className="close-button" onClick={() => setShowSettings(false)}>
                ✕
              </button>
            </div>
            <div className="modal-body">
              <label className="field">
                <span>Log path</span>
                <input
                  value={logPath}
                  onChange={(event) => setLogPath(event.target.value)}
                  placeholder="Auto-detect or set GOO_LOG_PATH"
                />
              </label>
              <label className="field">
                <span>Cache path</span>
                <input
                  value={cachePath}
                  onChange={(event) => setCachePath(event.target.value)}
                  placeholder="Optional .goo_cache.json"
                />
              </label>
              <label className="field">
                <span>TMDB API Key</span>
                <input
                  type="password"
                  value={tmdbApiKey}
                  onChange={(event) => setTmdbApiKey(event.target.value)}
                  placeholder={tmdbKeyPresent ? "Saved in Windows Credential Manager" : "Optional (or set TMDB_API_KEY env)"}
                />
              </label>
              <div className="field">
                <span className="field-title">Recommendation Engine</span>
                <div className="provider-toggle">
                  <button
                    type="button"
                    className={`provider-option ${aiProvider === "gemini" ? "active" : ""}`}
                    onClick={() => {
                      setAiProvider("gemini");
                      clearModelTest();
                    }}
                  >
                    Google Gemini
                  </button>
                  <button
                    type="button"
                    className={`provider-option ${aiProvider === "nim" ? "active" : ""}`}
                    onClick={() => {
                      setAiProvider("nim");
                      clearModelTest();
                    }}
                  >
                    NVIDIA NIM
                  </button>
                </div>
              </div>

              {aiProvider === "gemini" ? (
                <div className="field">
                  <span>Gemini API Key</span>
                  <div className="model-input-row">
                    <input
                      aria-label="Gemini API key"
                      type="password"
                      value={geminiApiKey}
                      onChange={(event) => {
                        setGeminiApiKey(event.target.value);
                        clearModelTest();
                      }}
                      placeholder={geminiKeyPresent ? "Configured" : "Enter a key or set GEMINI_API_KEY"}
                    />
                    <button type="button" className="test-model-btn" disabled={testingModel} onClick={testModel}>
                      {testingModel ? "Testing..." : "Test Gemini"}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <label className="field">
                    <span>NVIDIA NIM API Key</span>
                    <input
                      type="password"
                      value={nimApiKey}
                      onChange={(event) => {
                        setNimApiKey(event.target.value);
                        clearModelTest();
                      }}
                      placeholder={nimKeyPresent ? "Saved in Windows Credential Manager" : "Required for recommendations (or set NVIDIA_API_KEY)"}
                    />
                  </label>

                  <div className="field">
                    <span>NVIDIA NIM Model</span>
                    <div className="model-input-row">
                      <input
                        value={nimModel}
                        onChange={(event) => {
                          setNimModel(event.target.value);
                          clearModelTest();
                        }}
                        placeholder="Enter model name (e.g. google/diffusiongemma-26b-a4b-it)"
                      />
                      <button
                        type="button"
                        className="test-model-btn"
                        disabled={testingModel || !nimModel.trim()}
                        onClick={testModel}
                        title="Ping NVIDIA NIM with this model to verify it is active"
                      >
                        {testingModel ? "Testing..." : "Test Model"}
                      </button>
                    </div>
                  </div>
                </>
              )}
              {modelTestStatus && (
                <div className={`model-test-result ${modelTestStatus.success ? "success" : "error"}`} role="status">
                  {modelTestStatus.message}
                </div>
              )}
            </div>
            <div className="modal-footer">
              {(tmdbKeyPresent || nimKeyPresent || geminiKeyPresent) && (
                <button
                  className="secondary"
                  onClick={() => {
                    invoke("clear_keys")
                      .then(() => {
                        setTmdbKeyPresent(false);
                        setNimKeyPresent(false);
                        setGeminiKeyPresent(false);
                        setTmdbApiKey("");
                        setNimApiKey("");
                        setGeminiApiKey("");
                        clearModelTest();
                      })
                      .catch(err => {
                        const message = err instanceof Error ? err.message : String(err);
                        setError(message);
                      });
                  }}
                >
                  Clear Keys
                </button>
              )}
              <button
                className="secondary"
                onClick={async () => {
                  const ok = window.confirm(
                    "Clear the entire watch log? VLC will recreate it on next play."
                  );
                  if (!ok) return;
                  setBusyAction("delete-log");
                  try {
                    await invoke("delete_log", {
                      logPath: logPath.trim() ? logPath.trim() : null,
                    });
                    await loadHistory();
                  } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    setError(message);
                  } finally {
                    setBusyAction(null);
                  }
                }}
                disabled={busyAction !== null}
              >
                Clear Log
              </button>
              <button className="secondary" onClick={() => setShowSettings(false)}>
                Cancel
              </button>
              <button
                className="primary"
                onClick={() => {
                  setShowSettings(false);
                  saveSettings()
                    .then(() => {
                      if (tmdbApiKey.trim()) {
                        setTmdbKeyPresent(true);
                        setTmdbApiKey("");
                      }
                      if (nimApiKey.trim()) {
                        setNimKeyPresent(true);
                        setNimApiKey("");
                      }
                      if (geminiApiKey.trim()) {
                        setGeminiKeyPresent(true);
                        setGeminiApiKey("");
                      }
                      return loadHistory();
                    })
                    .catch(err => {
                      const message = err instanceof Error ? err.message : String(err);
                      setError(message);
                    });
                }}
              >
                Save & Refresh
              </button>
            </div>
          </div>
        </div>
      )}

      {cacheWarning && <div className="banner warning">Cache: {cacheWarning}</div>}
      {metadataInterrupted && (
        <div className="banner warning" role="status">Some TMDB details could not be loaded. Refresh to try again.</div>
      )}
      {visibleError && (
        <div className="banner error">
          {visibleError}
          {visibleError.toLowerCase().includes("tmdb") && (
            <span className="hint">
              Set a key in Settings or via TMDB_API_KEY.
            </span>
          )}
          {visibleError.toLowerCase().includes("nim") && (
            <span className="hint">
              Set or update your NVIDIA key in Settings or via NVIDIA_API_KEY.
            </span>
          )}
        </div>
      )}

      {status === "loading" && (
        <div className="status">Loading your latest plays.</div>
      )}

      {showRecsModal && (
        <div className="modal-overlay" onClick={() => setShowRecsModal(false)}>
          <div className="modal recs-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title-block">
                <h2>Recommendations</h2>
                <div className="reco-status">
                  {recommendationStage === "generating" ? (
                    <span className="curating">
                      Curating insights via {aiProvider === "nim" ? "NVIDIA NIM" : "Google Gemini"}...
                    </span>
                  ) : recommendationStage === "metadata" ? (
                    <span role="status">Fetching posters and links…</span>
                  ) : null}
                </div>
              </div>
              <div className="modal-header-actions">
                <button
                  className="icon-button"
                  onClick={getRecommendations}
                  disabled={recommendationStage !== "idle"}
                  title="Refresh Recommendations"
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className={recommendationStage !== "idle" ? "spin" : ""}
                  >
                    <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2" />
                  </svg>
                </button>
                <button className="close-button" onClick={() => setShowRecsModal(false)}>
                  ✕
                </button>
              </div>
            </div>
            {recommendationsError && (
              <div className="banner error" role="alert">{recommendationsError}</div>
            )}

            <div className="recs-layout">
              <aside className="recs-sidebar">
                <div className="sidebar-section">
                  <h3>Exclusion List</h3>
                  <textarea
                    className="exclusion-textarea"
                    value={rawExclusionText}
                    onChange={(e) => {
                      const text = e.target.value;
                      setRawExclusionText(text);
                      const titles = text.split(",")
                        .map(t => t.trim())
                        .filter(t => t !== "");
                      setManualExclusions(titles);
                      localStorage.setItem("goo_manual_exclusions", JSON.stringify(titles));
                    }}
                    onBlur={() => void saveExclusions(manualExclusions)}
                    placeholder="Titles separated by commas..."
                  />
                  <span className="hint">Comma separated list of titles the AI will never suggest, but will use to fuel better fits.</span>
                </div>
              </aside>

              <div className="recs-body">
                {recommendations.length > 0 ? (
                  <div className="recs-grid">
                    {recommendations.map((rec) => {
                      const title = rec.title;
                      const tmdbLink = rec.tmdb_url || `https://www.themoviedb.org/search?query=${encodeURIComponent(title)}`;
                      return (
                        <article className="card reco-card" key={recommendationKey(rec)}>
                          <div
                            className="poster"
                            onClick={(event) => {
                              event.preventDefault();
                              void openExternalLink(tmdbLink);
                            }}
                          >
                            {rec.poster_url ? (
                              <img src={rec.poster_url} alt={`${title} poster`} decoding="async" />
                            ) : (
                              <div className="poster-fallback">
                                <span>{title}</span>
                              </div>
                            )}
                            <div className="poster-overlay">
                              <button
                                className="mark-watched-icon"
                                title="Mark as watched and remove"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  dismissRecommendation(title);
                                  addExclusion(title);
                                }}
                              >
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                                  <polyline points="20 6 9 17 4 12" />
                                </svg>
                              </button>
                            </div>
                          </div>
                          <div className="card-body">
                            <div className="title-row">
                              <h3 title={title}>{title}</h3>
                              <span className="badge">{rec.year}</span>
                            </div>
                            <div className="director">{rec.director}</div>
                            <div className="reco-genres">
                              {rec.genres?.map((g, i) => (
                                <span key={i} className="genre-tag">{g}</span>
                              ))}
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : recommendationStage === "idle" && !recommendationsError ? (
                  <div className="status empty">Refresh for film recommendations.</div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      )}

      {status === "idle" && items.length === 0 && (
        <div className="status empty">No history yet. Play something in VLC.</div>
      )}

      <section className="grid">
        {items.map((item) => {
          const entry = item.entry;
          const title = entry.movie?.title ?? entry.cleaned_title;
          const year = entry.release_year ?? releaseYear(entry.movie?.release_date ?? null);
          const tmdbLink =
            entry.tmdb_url ??
            `https://www.themoviedb.org/search?query=${encodeURIComponent(
              entry.cleaned_title
            )}`;
          const poster = entry.poster_url ?? null;

          const menuKey = item.key;
          const isMenuOpen = activeMenuKey === menuKey;

          return (
            <article className={`card ${isMenuOpen ? "menu-open" : ""}`} key={item.key}>
              <div className="poster-container">
                <a
                  className="poster"
                  href={tmdbLink}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => {
                    event.preventDefault();
                    void openExternalLink(tmdbLink);
                  }}
                >
                  {poster ? (
                    <img src={poster} alt={`${title} poster`} loading="lazy" decoding="async" />
                  ) : (
                    <div className="poster-fallback">
                      <span>{title}</span>
                      <button
                        type="button"
                        className="link-tmdb-btn"
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          void handleManualLink(entry);
                        }}
                        title="Link TMDB movie ID"
                      >
                        Link TMDB ID
                      </button>
                    </div>
                  )}
                </a>

                {/* On-hover three-dot menu on top right of poster */}
                <div className="card-menu-wrapper" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`card-menu-trigger ${isMenuOpen ? "active" : ""}`}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setActiveMenuKey(isMenuOpen ? null : menuKey);
                    }}
                    title="Movie options"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                      <circle cx="12" cy="5" r="2" />
                      <circle cx="12" cy="12" r="2" />
                      <circle cx="12" cy="19" r="2" />
                    </svg>
                  </button>

                  {isMenuOpen && (
                    <div className="card-dropdown-menu" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="dropdown-item"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setActiveMenuKey(null);
                          void openExternalLink(tmdbLink);
                        }}
                        title="Open on TMDB"
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                          <polyline points="15 3 21 3 21 9" />
                          <line x1="10" y1="14" x2="21" y2="3" />
                        </svg>
                        <span>TMDB</span>
                      </button>

                      <button
                        type="button"
                        className="dropdown-item"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setActiveMenuKey(null);
                          void handleManualLink(entry);
                        }}
                        title="Edit TMDB ID"
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                        </svg>
                        <span>Edit ID</span>
                      </button>

                      <div className="dropdown-divider" />

                      <button
                        type="button"
                        className="dropdown-item delete-item"
                        onClick={async (e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          setActiveMenuKey(null);
                          const ok = window.confirm(
                            "Remove this title from your history?"
                          );
                          if (!ok) return;
                          addExclusion(entry.cleaned_title);
                          setBusyAction("delete-entry");
                          try {
                            await invoke("delete_entry", {
                              logPath: logPath.trim() ? logPath.trim() : null,
                              cleanedTitle: entry.cleaned_title,
                              releaseYear: entry.release_year ?? null,
                            });
                            await loadHistory();
                          } catch (err) {
                            const message = err instanceof Error ? err.message : String(err);
                            setError(message);
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                        disabled={busyAction !== null}
                        title="Delete from history"
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M3 6h18" />
                          <path d="M8 6V4h8v2" />
                          <path d="M6 6l1 14h10l1-14" />
                        </svg>
                        <span>Delete</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="card-body">
                <div className="title-row">
                  <h3 title={title}>{title}</h3>
                  {year && <span className="badge">{year}</span>}
                </div>
                <div className="meta">
                  <span className="meta-item">{formatDate(item.watchedAt)}</span>
                </div>
              </div>
            </article>
          );
        })}
      </section>
    </div>
  );
}
