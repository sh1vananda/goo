# GOO

A minimal VLC watch history tracker that automatically logs your viewing activity and enriches it with metadata from TMDB.

## Features

- **Automatic Logging**: VLC Lua script logs every video you play
- **TMDB Integration**: Fetches movie metadata, posters, and links
- **Smart Title Cleaning**: Removes quality tags, codecs, and other filename junk
- **Tauri Desktop App**: Fast, native desktop interface
- **CLI Tool**: Command-line interface for processing logs
- **Minimal UI**: Clean, dark, focused design

## Architecture

```
┌─────────────────┐
│  VLC Player     │  Logs playback to text file
└────────┬────────┘
         │
         v
┌─────────────────┐
│  .goo_watch_log │  Raw log file (timestamp|file path)
└────────┬────────┘
         │
         v
┌─────────────────┐
│  Rust Backend   │  Parses logs, cleans titles, fetches TMDB
└────────┬────────┘
         │
         v
┌─────────────────┐
│  Tauri App      │  Desktop UI displaying watch history
└─────────────────┘
```

## Prerequisites

- **VLC Media Player**: For automatic logging
- **Rust**: Rust 1.89 or newer with Cargo
- **Tauri CLI**: Version 2, available as `cargo tauri`
- **Node.js**: For the Tauri frontend
- **TMDB API Key**: [Get one here](https://www.themoviedb.org/settings/api) (free)

## Installation

### 1. VLC Lua Script Setup

On Windows, GOO copies the Lua logger and configures VLC on first launch. Restart VLC if it is already open. See the [VLC setup guide](vlc/README.md) for manual setup on macOS and Linux.

VLC must have Lua enabled.

### 2. Set TMDB API Key

```bash
# Windows (PowerShell)
$env:TMDB_API_KEY = "your_api_key_here"

# macOS/Linux
export TMDB_API_KEY="your_api_key_here"
```

Or enter it directly in the app's settings panel.

### 3. Run or Build the Desktop App

From the repository root, install the tools once.

```sh
cargo install tauri-cli --version "^2" --locked
npm ci --prefix frontend
```

Start development with one command. Tauri starts Vite on port `1420` and launches GOO.

```sh
cargo tauri dev
```

Build the production frontend and installers with one command.

```sh
cargo tauri build
```

Windows installers are written under `src-tauri/target/release/bundle`.
## Usage

### Desktop App

1. Launch the app: `cargo tauri dev`
2. Click the **⋮** icon to open settings (optional)
3. Enter your TMDB API key if not set as environment variable
4. Click **🔄** to refresh and load your watch history
5. Browse your movies with posters, titles, and TMDB links

**Settings**:
- **Log Path**: Auto-detected from `%APPDATA%\vlc\.goo_watch_log.txt`
- **Cache Path**: Auto-detected (stores TMDB results)
- **API Keys**: Saved in Windows Credential Manager or supplied through environment variables
- **Recommendations**: Choose Gemini or NVIDIA NIM. **Test Gemini** checks the configured key and model using a sample film request. TMDB posters and links are optional.

### CLI Tool

```bash
# Clean and enrich watch history (outputs JSON)
cargo run enrich

# Clean titles without TMDB enrichment
cargo run clean

# Specify custom paths
cargo run enrich /path/to/log.txt /path/to/cache.json
```

### Log Format

The VLC script writes to `.goo_watch_log.txt`:
```
2026-01-28T12:34:56Z|file:///C:/Movies/Blade.Runner.2049.1080p.mkv
2026-01-28T13:45:00Z|file:///C:/Movies/Dune.Part.Two.2024.2160p.mkv
```

Each line: `ISO8601_timestamp|file_uri`

## How Title Cleaning Works

Example transformation:
```
Amores.Perros.2000.1080p.BluRay.x264.AAC5.1-[YTS.MX].mp4
↓
Amores Perros
```

The cleaning process:
1. Remove bracketed content: `[YTS.MX]`, `(2000)`, etc.
2. Remove codec/quality tags: `AAC5.1`, `1080p`, `x264`, etc.
3. Replace separators (`.`, `_`, `-`) with spaces
4. Remove years (1900-2099)
5. Remove standalone numbers

Regex patterns removed:
- Quality: `480p`, `720p`, `1080p`, `2160p`, `4k`, etc.
- Codecs: `x264`, `x265`, `h264`, `h265`, `hevc`, `aac`, `dts`, etc.
- Sources: `bluray`, `webrip`, `web-dl`, `hdr`, `dvdrip`, etc.
- Release groups: `yts`, `yify`, `rarbg`, `etrg`, `pahe`, etc.

## Features in Detail

### Deduplication
The app automatically filters duplicate entries, keeping only the most recent viewing of each unique movie.

### TMDB Caching
Movie metadata is cached locally to reduce API calls. Delete `.goo_cache.json` to force refresh.

### Minimal UI
- Pure black background (`#000000`)
- Sharp corners (6px radius)
- Tiny cards (140px minimum width)
- No gradients, no shadows
- Fast transitions (100-150ms)
- Hover to see full titles (1s delay)

## Project Structure

```
goo/
├── src/                 # Rust library
│   ├── lib.rs          # Log parsing, title cleaning
│   ├── app.rs          # Main application logic
│   ├── tmdb.rs         # TMDB API client
│   ├── enrich.rs       # Enrichment with caching
│   └── main.rs         # CLI entry point
├── src-tauri/          # Tauri desktop app
│   └── src/main.rs     # Tauri backend
├── frontend/           # React frontend
│   ├── src/
│   │   ├── App.tsx     # Main UI component
│   │   └── styles.css  # Minimal dark theme
│   └── package.json
├── vlc/
│   ├── goo_logger_intf.lua  # VLC interface script
│   └── README.md            # VLC setup instructions
└── README.md
```

## Troubleshooting

### VLC Script Not Running

1. Check `Tools → Messages` (Ctrl+M) with verbosity 2
2. Verify `lua=0` is NOT in `vlcrc`
3. Confirm script is in the correct directory:
   - Windows: `%APPDATA%\vlc\lua\intf\`
   - macOS: `~/Library/Application Support/org.videolan.vlc/lua/intf/`
   - Linux: `~/.local/share/vlc/lua/intf/`

### TMDB Errors

- Ensure API key is set (environment variable or app settings)
- Check internet connection
- Verify API key is valid at [TMDB settings](https://www.themoviedb.org/settings/api)

### Missing Metadata

- Delete cache: `rm ~/.goo_cache.json` (or `%APPDATA%\vlc\.goo_cache.json`)
- Click refresh to re-fetch from TMDB
- Check if title cleaning is too aggressive (adjust regex in `src/lib.rs`)

### Empty History

- Play a video in VLC
- Check if log file exists: `%APPDATA%\vlc\.goo_watch_log.txt`
- Verify VLC script is loaded (check Messages window)

## Development

```bash
# Run tests
cargo test

# Format code
cargo fmt

# Lint
cargo clippy

# Frontend dev server
cd frontend && npm run dev

# Tauri dev with hot reload, from the repository root
cargo tauri dev
```

### Windows smoke tests

For Windows smoke tests, set the process environment variable `GOO_APPDATA_DIR` to a dedicated directory. GOO will use it for its settings, the default watch log and cache, and Lua logger setup. Use a separate `WEBVIEW2_USER_DATA_FOLDER` to isolate browser storage.

### Windows performance baseline

With Node.js 22 or newer, build the frontend and run the benchmark from the repository root.

```powershell
npm --prefix frontend run build
node scripts/perf-baseline.mjs prepare
node scripts/perf-baseline.mjs run
```

The benchmark runs three trials per scenario in a release build using isolated WebView2 profiles and local Gemini and TMDB fixtures. It measures launch to the first history frame, refresh to completion, time to the first recommendation cards, artwork decoding, and request counts. It also times the native history loader before IPC serialization. Results and synthetic profiles are written to `target/perf-baseline/runs`. The harness uses synthetic records and API keys.

Run `node scripts/perf-baseline.mjs run 5 large-seeded --check-grid` to focus on the 1,000-title library and verify offscreen rendering, scrolling, keyboard focus, and card menus in WebView2.

## License

MIT

## Credits

- TMDB for movie metadata
- VLC for the amazing media player and Lua API
- Tauri for the lightweight desktop framework
