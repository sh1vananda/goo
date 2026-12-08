#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use goo::history::HistoryCard;
use goo::recommendations::{EnrichedRecommendation, Recommendation};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize)]
struct HistoryPayload {
    entries: Vec<HistoryCard>,
    cache_warning: Option<String>,
    metadata_interrupted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredSettings {
    log_path: Option<String>,
    cache_path: Option<String>,
    #[serde(default)]
    manual_exclusions: Vec<String>,
    #[serde(default)]
    ai_provider: Option<String>,
    #[serde(default)]
    nim_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
struct SettingsPayload {
    log_path: Option<String>,
    cache_path: Option<String>,
    tmdb_key_present: bool,
    nim_key_present: bool,
    gemini_key_present: bool,
    manual_exclusions: Vec<String>,
    ai_provider: String,
    nim_model: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct SettingsInput {
    log_path: Option<String>,
    cache_path: Option<String>,
    tmdb_api_key: Option<String>,
    nim_api_key: Option<String>,
    gemini_api_key: Option<String>,
    manual_exclusions: Option<Vec<String>>,
    ai_provider: Option<String>,
    nim_model: Option<String>,
}

#[tauri::command]
async fn load_history(
    log_path: Option<String>,
    cache_path: Option<String>,
    tmdb_api_key: Option<String>,
    preview: tauri::ipc::Channel<Vec<HistoryCard>>,
) -> Result<HistoryPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read_settings();
        let log_path = resolve_log_path(log_path.or(settings.log_path))?;
        let cache_path = cache_path.or(settings.cache_path);
        let api_key = resolve_tmdb_key(tmdb_api_key);

        let cache_path = cache_path.as_deref().map(Path::new);
        let api_key = api_key.as_deref();
        let history = goo::app::load_history_cards(
            &log_path,
            cache_path,
            api_key,
            |entries| {
                let _ = preview.send(entries);
            },
        )
        .map_err(|err| err.to_string())?;

        Ok(HistoryPayload {
            entries: history.entries,
            cache_warning: history.cache_warning,
            metadata_interrupted: history.metadata_interrupted,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn load_settings() -> Result<SettingsPayload, String> {
    let settings = read_settings();
    let tmdb_key_present = resolve_tmdb_key(None).is_some();
    let nim_key_present = read_nim_key().is_some()
        || std::env::var("NVIDIA_API_KEY").ok().and_then(normalize_key).is_some()
        || std::env::var("NIM_API_KEY").ok().and_then(normalize_key).is_some();
    let gemini_key_present = resolve_gemini_key(None).is_some();
    let ai_provider = settings.ai_provider.unwrap_or_else(|| "gemini".to_string());
    let nim_model = settings
        .nim_model
        .unwrap_or_else(|| "google/diffusiongemma-26b-a4b-it".to_string());
    Ok(SettingsPayload {
        log_path: settings.log_path,
        cache_path: settings.cache_path,
        tmdb_key_present,
        nim_key_present,
        gemini_key_present,
        manual_exclusions: settings.manual_exclusions,
        ai_provider,
        nim_model,
    })
}

#[tauri::command]
fn save_settings(settings: SettingsInput) -> Result<(), String> {
    let mut stored = read_settings();
    stored.log_path = settings.log_path;
    stored.cache_path = settings.cache_path;
    if let Some(exclusions) = settings.manual_exclusions {
        stored.manual_exclusions = exclusions;
    }
    if let Some(provider) = settings.ai_provider {
        stored.ai_provider = Some(provider);
    }
    if let Some(model) = settings.nim_model {
        stored.nim_model = Some(model);
    }
    write_settings(&stored)?;
    if let Some(key) = settings.tmdb_api_key.and_then(normalize_key) {
        store_tmdb_key(&key)?;
    }
    if let Some(key) = settings.nim_api_key.and_then(normalize_key) {
        store_nim_key(&key)?;
    }
    if let Some(key) = settings.gemini_api_key.and_then(normalize_key) {
        store_gemini_key(&key)?;
    }
    Ok(())
}

#[tauri::command]
fn clear_keys() -> Result<(), String> {
    let _ = delete_tmdb_key();
    let _ = delete_nim_key();
    let _ = delete_gemini_key();
    Ok(())
}

#[tauri::command]
fn delete_log(log_path: Option<String>) -> Result<(), String> {
    let settings = read_settings();
    let log_path = resolve_log_path(log_path.or(settings.log_path))?;
    delete_log_file(&log_path)
}


#[tauri::command]
async fn test_nim_model(api_key: Option<String>, model: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key = api_key
            .and_then(normalize_key)
            .or_else(read_nim_key)
            .or_else(|| std::env::var("NVIDIA_API_KEY").ok().and_then(normalize_key))
            .or_else(|| std::env::var("NIM_API_KEY").ok().and_then(normalize_key))
            .ok_or_else(|| "NVIDIA API key not found. Please enter an API key to test the model.".to_string())?;

        goo::nim::test_nim_model(&key, &model)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn test_gemini_model(api_key: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let key = resolve_gemini_key(api_key).ok_or_else(|| GEMINI_KEY_MISSING.to_string())?;
        goo::gemini::test_model(&key)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn get_recommendations(
    exclusion_list: Vec<String>,
    ai_provider: Option<String>,
    gemini_api_key: Option<String>,
    nim_api_key: Option<String>,
    nim_model: Option<String>,
) -> Result<Vec<Recommendation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read_settings();
        let provider = ai_provider
            .or(settings.ai_provider)
            .unwrap_or_else(|| "gemini".to_string());

        if provider.eq_ignore_ascii_case("nim") {
            let api_key = nim_api_key
                .and_then(normalize_key)
                .or_else(read_nim_key)
                .or_else(|| std::env::var("NVIDIA_API_KEY").ok().and_then(normalize_key))
                .or_else(|| std::env::var("NIM_API_KEY").ok().and_then(normalize_key))
                .ok_or_else(|| "NIM API key not found. Set it in Settings or via NVIDIA_API_KEY.".to_string())?;

            let model = nim_model.as_deref().or(settings.nim_model.as_deref());
            goo::nim::generate_recommendations(&api_key, model, exclusion_list)
        } else {
            let api_key = resolve_gemini_key(gemini_api_key).ok_or_else(|| GEMINI_KEY_MISSING.to_string())?;
            goo::gemini::generate_recommendations(&api_key, exclusion_list)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn enrich_recommendations(
    recommendations: Vec<Recommendation>,
    tmdb_api_key: Option<String>,
) -> Result<Vec<EnrichedRecommendation>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = resolve_tmdb_key(tmdb_api_key).map(goo::tmdb::TmdbClient::new);
        goo::recommendations::enrich_recommendations(recommendations, client.as_ref())
    })
    .await
    .map_err(|err| err.to_string())
}

#[tauri::command]
fn delete_entry(
    log_path: Option<String>,
    cleaned_title: String,
    release_year: Option<i32>,
) -> Result<(), String> {
    let settings = read_settings();
    let log_path = resolve_log_path(log_path.or(settings.log_path))?;
    delete_log_entries(&log_path, &cleaned_title, release_year)
}

#[tauri::command]
#[allow(deprecated)]
fn open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_shell::ShellExt;
    if app.shell().open(&url, None).is_ok() {
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Err("Failed to open URL".to_string())
}

#[tauri::command]
async fn set_manual_tmdb_id(
    log_path: Option<String>,
    cache_path: Option<String>,
    cleaned_title: String,
    release_year: Option<i32>,
    tmdb_id: u32,
    tmdb_api_key: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read_settings();
        let log_path = resolve_log_path(log_path.or(settings.log_path))?;
        let cache_path = cache_path
            .or(settings.cache_path)
            .map(PathBuf::from)
            .unwrap_or_else(|| goo::app::default_cache_path(&log_path));

        let api_key = resolve_tmdb_key(tmdb_api_key)
            .ok_or_else(|| "TMDB API key required to link movie ID. Set it in Settings.".to_string())?;

        let client = goo::tmdb::TmdbClient::new(api_key);
        let movie = client
            .get_movie(tmdb_id)
            .map_err(|e| format!("Failed to fetch movie from TMDB: {e}"))?
            .ok_or_else(|| format!("Movie with TMDB ID {tmdb_id} not found on TMDB."))?;

        goo::enrich::MovieCache::store_manual(&cache_path, &cleaned_title, release_year, movie)
            .map_err(|e| format!("Could not save the TMDB match: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resolve_log_path(arg: Option<String>) -> Result<PathBuf, String> {
    if let Some(value) = arg {
        return Ok(PathBuf::from(value));
    }

    goo::app::default_log_path().ok_or_else(|| {
        "Log path not found. Set GOO_LOG_PATH or pass a path.".to_string()
    })
}

fn read_settings() -> StoredSettings {
    let Some(path) = settings_path() else {
        return StoredSettings::default();
    };

    let Ok(content) = fs::read_to_string(path) else {
        return StoredSettings::default();
    };

    serde_json::from_str(&content).unwrap_or_default()
}

fn write_settings(settings: &StoredSettings) -> Result<(), String> {
    let Some(path) = settings_path() else {
        return Err("Settings path not available".to_string());
    };
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    let payload = serde_json::to_string_pretty(settings).map_err(|err| err.to_string())?;
    fs::write(path, payload).map_err(|err| err.to_string())
}

fn settings_path() -> Option<PathBuf> {
    let base = config_base_dir()?;
    Some(base.join("settings.json"))
}

fn config_base_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        goo::app::windows_appdata_dir().map(|base| base.join("goo"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|base| PathBuf::from(base).join("Library").join("Application Support").join("goo"))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(base) = std::env::var_os("XDG_CONFIG_HOME") {
            return Some(PathBuf::from(base).join("goo"));
        }
        std::env::var_os("HOME").map(|base| PathBuf::from(base).join(".config").join("goo"))
    }
}

fn normalize_key(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

const GEMINI_KEY_MISSING: &str = "Gemini API key not found. Set it in Settings or via GEMINI_API_KEY.";

fn resolve_gemini_key(input: Option<String>) -> Option<String> {
    input.and_then(normalize_key).or_else(read_gemini_key).or_else(|| {
        ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_API_KEY"]
            .into_iter()
            .find_map(|name| std::env::var(name).ok().and_then(normalize_key))
    })
}

fn resolve_tmdb_key(input: Option<String>) -> Option<String> {
    input
        .and_then(normalize_key)
        .or_else(read_tmdb_key)
        .or_else(|| std::env::var("TMDB_API_KEY").ok().and_then(normalize_key))
}

#[cfg(target_os = "windows")]
fn read_tmdb_key() -> Option<String> {
    let entry = keyring::Entry::new("goo", "tmdb_api_key").ok()?;
    match entry.get_password() {
        Ok(value) => normalize_key(value),
        Err(_) => None,
    }
}

#[cfg(not(target_os = "windows"))]
fn read_tmdb_key() -> Option<String> {
    None
}

#[cfg(target_os = "windows")]
fn store_tmdb_key(value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new("goo", "tmdb_api_key").map_err(|err| err.to_string())?;
    entry.set_password(value).map_err(|err| err.to_string())
}

#[cfg(not(target_os = "windows"))]
fn store_tmdb_key(_value: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn delete_tmdb_key() -> Result<(), String> {
    let entry = keyring::Entry::new("goo", "tmdb_api_key").map_err(|err| err.to_string())?;
    entry.delete_password().map_err(|err| err.to_string())
}

#[cfg(target_os = "windows")]
fn read_nim_key() -> Option<String> {
    let entry = keyring::Entry::new("goo", "nim_api_key").ok()?;
    match entry.get_password() {
        Ok(value) => normalize_key(value),
        Err(_) => None,
    }
}

#[cfg(not(target_os = "windows"))]
fn read_nim_key() -> Option<String> {
    None
}

#[cfg(target_os = "windows")]
fn store_nim_key(value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new("goo", "nim_api_key").map_err(|err| err.to_string())?;
    entry.set_password(value).map_err(|err| err.to_string())
}

#[cfg(not(target_os = "windows"))]
fn store_nim_key(_value: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn delete_nim_key() -> Result<(), String> {
    let entry = keyring::Entry::new("goo", "nim_api_key").map_err(|err| err.to_string())?;
    entry.delete_password().map_err(|err| err.to_string())
}

#[cfg(not(target_os = "windows"))]
fn delete_nim_key() -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn read_gemini_key() -> Option<String> {
    let entry = keyring::Entry::new("goo", "gemini_api_key").ok()?;
    match entry.get_password() {
        Ok(value) => normalize_key(value),
        Err(_) => None,
    }
}

#[cfg(not(target_os = "windows"))]
fn read_gemini_key() -> Option<String> {
    None
}

#[cfg(target_os = "windows")]
fn store_gemini_key(value: &str) -> Result<(), String> {
    let entry = keyring::Entry::new("goo", "gemini_api_key").map_err(|err| err.to_string())?;
    entry.set_password(value).map_err(|err| err.to_string())
}

#[cfg(not(target_os = "windows"))]
fn store_gemini_key(_value: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "windows")]
fn delete_gemini_key() -> Result<(), String> {
    let entry = keyring::Entry::new("goo", "gemini_api_key").map_err(|err| err.to_string())?;
    entry.delete_password().map_err(|err| err.to_string())
}

#[cfg(not(target_os = "windows"))]
fn delete_gemini_key() -> Result<(), String> {
    Ok(())
}

fn install_vlc_logger() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let Some(appdata) = goo::app::windows_appdata_dir() else {
            return Ok(());
        };
        let vlc_dir = appdata.join("vlc");
        let intf_dir = vlc_dir.join("lua").join("intf");
        fs::create_dir_all(&intf_dir).map_err(|err| err.to_string())?;

        let target = intf_dir.join("goo_logger_intf.lua");
        let payload = include_bytes!("../../vlc/goo_logger_intf.lua");
        if fs::read(&target).map(|existing| existing == payload).unwrap_or(false) {
            ensure_vlcrc(&vlc_dir)?;
            return Ok(());
        }

        fs::write(&target, payload).map_err(|err| err.to_string())?;
        ensure_vlcrc(&vlc_dir)?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        // Non-Windows installs are currently manual.
    }

    Ok(())
}

#[cfg(target_os = "windows")]
fn ensure_vlcrc(vlc_dir: &Path) -> Result<(), String> {
    let vlcrc_path = vlc_dir.join("vlcrc");
    let content = match fs::read_to_string(&vlcrc_path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(err.to_string()),
    };
    let updated = configure_vlc_logger(&content);
    if updated == content {
        return Ok(());
    }
    fs::write(&vlcrc_path, updated).map_err(|err| err.to_string())
}

#[cfg(target_os = "windows")]
fn configure_vlc_logger(content: &str) -> String {
    let uses_crlf = content.contains("\r\n");
    let content = upsert_setting(content, "lua-intf", "goo_logger_intf");
    let mut updated = upsert_extraintf(&content, "luaintf");
    // VLC 3 strips the last byte of each line, including the final line.
    updated.push('\n');
    if uses_crlf {
        updated.replace('\n', "\r\n")
    } else {
        updated
    }
}

#[cfg(all(test, target_os = "windows"))]
#[test]
fn vlc_logger_config_terminates_the_last_option_and_preserves_interfaces() {
    assert!(configure_vlc_logger("").ends_with("extraintf=luaintf\n"));
    let existing = "volume=188\r\nextraintf=rc\r\nlua-intf=old_logger";
    let updated = configure_vlc_logger(existing);
    assert_eq!(updated, "volume=188\r\nextraintf=rc:luaintf\r\nlua-intf=goo_logger_intf\r\n");
    assert_eq!(configure_vlc_logger(&updated), updated);
}

#[cfg(target_os = "windows")]
fn upsert_setting(content: &str, key: &str, value: &str) -> String {
    let mut found = false;
    let mut lines = Vec::new();
    for line in content.lines() {
        if is_setting_line(line, key) {
            lines.push(format!("{key}={value}"));
            found = true;
        } else {
            lines.push(line.to_string());
        }
    }

    if !found {
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push(format!("{key}={value}"));
    }

    lines.join("\n")
}

#[cfg(target_os = "windows")]
fn upsert_extraintf(content: &str, value: &str) -> String {
    let key = "extraintf";
    let mut found = false;
    let mut lines = Vec::new();
    for line in content.lines() {
        if is_setting_line(line, key) {
            found = true;
            lines.push(format!("{key}={}", merge_extraintf_value(line, value)));
        } else {
            lines.push(line.to_string());
        }
    }

    if !found {
        if !lines.is_empty() {
            lines.push(String::new());
        }
        lines.push(format!("{key}={value}"));
    }

    lines.join("\n")
}

#[cfg(target_os = "windows")]
fn merge_extraintf_value(line: &str, value: &str) -> String {
    let Some((_, raw)) = line.split_once('=') else {
        return value.to_string();
    };
    let mut items: Vec<String> = raw
        .split(|ch| ch == ':' || ch == ',')
        .map(|item| item.trim())
        .filter(|item| !item.is_empty())
        .map(|item| item.to_string())
        .collect();

    if !items.iter().any(|item| item.eq_ignore_ascii_case(value)) {
        items.push(value.to_string());
    }

    items.join(":")
}

#[cfg(target_os = "windows")]
fn is_setting_line(line: &str, key: &str) -> bool {
    let trimmed = line.trim_start();
    let trimmed = trimmed.strip_prefix('#').unwrap_or(trimmed).trim_start();
    trimmed.starts_with(&format!("{key}="))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|_| {
            if let Err(err) = install_vlc_logger() {
                eprintln!("Failed to install VLC logger: {err}");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_history,
            load_settings,
            save_settings,
            clear_keys,
            delete_log,
            delete_entry,
            get_recommendations,
            enrich_recommendations,
            set_manual_tmdb_id,
            open_url,
            test_nim_model,
            test_gemini_model
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn delete_log_file(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

fn delete_log_entries(
    path: &Path,
    cleaned_title: &str,
    release_year: Option<i32>,
) -> Result<(), String> {
    let target = cleaned_title.trim();
    if target.is_empty() {
        return Ok(());
    }

    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.to_string()),
    };

    let target_normalized = target.to_lowercase();
    let mut kept = Vec::new();
    let mut removed_any = false;

    for line in content.lines() {
        let should_remove = goo::parse_log_line(line)
            .map(|entry| {
                entry.cleaned_title.trim().to_lowercase() == target_normalized
                    && entry.release_year == release_year
            })
            .unwrap_or(false);

        if should_remove {
            removed_any = true;
            continue;
        }

        kept.push(line);
    }

    if !removed_any {
        return Ok(());
    }

    let mut new_content = kept.join("\n");
    if !new_content.is_empty() {
        new_content.push('\n');
    }
    fs::write(path, new_content).map_err(|err| err.to_string())
}
