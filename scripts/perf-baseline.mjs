import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { arch, cpus, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = join(repo, "target", "perf-baseline");
const stage = join(work, "source");
const cargoTarget = join(repo, "src-tauri", "target");

function edit(path, from, to) {
  const file = join(stage, path);
  const source = readFileSync(file, "utf8");
  assert(typeof from === "string" ? source.includes(from) : from.test(source),
    `Benchmark adapter needs updating for ${path}: ${from}`);
  writeFileSync(file, source.replace(from, to));
}

function prepare() {
  assert(existsSync(join(repo, "frontend", "dist", "index.html")), "Build the frontend first.");
  for (const item of [
    "Cargo.toml", "Cargo.lock", "src", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
    "src-tauri/build.rs", "src-tauri/tauri.conf.json", "src-tauri/src", "src-tauri/capabilities",
    "src-tauri/icons", "frontend/dist", "vlc/goo_logger_intf.lua",
  ]) {
    const destination = join(stage, item);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(repo, item), destination, { recursive: true });
  }
  const manifest = join(stage, "src-tauri", "Cargo.toml");
  writeFileSync(manifest, readFileSync(manifest, "utf8") + '\n[[bin]]\nname = "goo-perf"\npath = "src/main.rs"\n');

  // The staged binary uses loopback providers and its own config/WebView profiles.
  edit("src-tauri/src/main.rs", 'var_os("APPDATA").map(|base| PathBuf::from(base).join("goo"))',
    'var_os("GOO_PERF_PROFILE").map(PathBuf::from)');
  edit("src-tauri/src/main.rs", /if let Err\(err\) = install_vlc_logger\(\) \{[\s\S]*?\n            \}/,
    'if std::env::var_os("GOO_PERF_PROFILE").is_none() { return Err("Missing benchmark profile".into()); }');
  edit("src-tauri/src/main.rs", ".or_else(read_tmdb_key)", "");
  edit("src-tauri/src/main.rs", ".or_else(read_gemini_key)", "");
  edit("src-tauri/src/main.rs", "read_nim_key().is_some()", "false");
  edit("src-tauri/src/main.rs", "let history = goo::app::load_history_cards(",
    "let benchmark_start = std::time::Instant::now();\n        let history = goo::app::load_history_cards(");
  edit("src-tauri/src/main.rs", "Ok(HistoryPayload {", `
        let benchmark_ms = benchmark_start.elapsed().as_secs_f64() * 1000.0;
        if let Some(profile) = std::env::var_os("GOO_PERF_PROFILE") {
            use std::io::Write;
            let path = PathBuf::from(profile).join("history-native-ms.txt");
            if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(file, "{benchmark_ms}");
            }
        }
        Ok(HistoryPayload {`);
  edit("src/tmdb.rs", ".get(TMDB_SEARCH_URL)",
    '.get(&format!("{}/tmdb", std::env::var("GOO_PERF_PROVIDER").unwrap()))');
  edit("src/tmdb.rs", 'format!("{TMDB_IMAGE_BASE}{size}/{path}")',
    'format!("{}/poster/{size}/{path}", std::env::var("GOO_PERF_PROVIDER").unwrap())');
  edit("src/gemini.rs", "ureq::post(GEMINI_INTERACTIONS_URL)",
    'ureq::post(&format!("{}/gemini", std::env::var("GOO_PERF_PROVIDER").unwrap()))');
  edit("src-tauri/tauri.conf.json", "https://image.tmdb.org data:", "http://127.0.0.1:* data:");
  edit("src-tauri/tauri.conf.json", "https://fonts.googleapis.com", "");
  edit("src-tauri/tauri.conf.json", "https://fonts.googleapis.com https://fonts.gstatic.com", "");
  edit("src-tauri/tauri.conf.json", "https://fonts.gstatic.com", "");
  edit("frontend/dist/index.html", "</head>", '<script src="./perf-observer.js"></script></head>');
  writeFileSync(join(stage, "frontend/dist/perf-observer.js"), observer);

  const build = spawnSync("cargo", ["build", "--release", "--locked", "--offline",
    "--features", "tauri/custom-protocol", "--target-dir", cargoTarget, "--bin", "goo-perf",
    "--manifest-path", manifest], { cwd: repo, stdio: "inherit" });
  assert.equal(build.status, 0, build.error?.message ?? "Benchmark build failed");
  copyFileSync(join(cargoTarget, "release", "goo-perf.exe"), join(work, "goo-perf.exe"));
}

const observer = `
const results = window.gooPerf = {};
const time = () => performance.timeOrigin + performance.now();
results.longTasks = [];
if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
  new PerformanceObserver((list) => {
    for (const task of list.getEntries()) results.longTasks.push(task.duration);
  }).observe({ type: "longtask", buffered: true });
}
let previousHistoryButton = false;
let previousRecButton = false;
let firstHistory = false;
let firstRecs = false;
new MutationObserver(() => {
  const history = document.querySelector('[title="Refresh History"]');
  const recs = document.querySelector('[title="Refresh Recommendations"]');
  if (history) {
    if (document.querySelector('.grid > article') && !firstHistory) {
      firstHistory = true;
      results.firstCards = time();
      requestAnimationFrame(() => requestAnimationFrame(() => { results.firstFrame = time(); }));
    }
    if (!history.disabled && previousHistoryButton) {
      results.historyDone = time();
      results.historyCards = document.querySelectorAll('.grid > article').length;
    }
    previousHistoryButton = history.disabled;
  }
  if (recs) {
    if (document.querySelector('.recs-grid > article') && !firstRecs) {
      firstRecs = true;
      results.firstPicks = time();
    }
    if (!recs.disabled && previousRecButton) {
      results.recommendationsDone = time();
      const posters = [...document.querySelectorAll('.recs-grid img')];
      Promise.allSettled(posters.map(poster => poster.decode())).then(() => {
        results.posterCount = posters.filter(poster => poster.naturalWidth > 0).length;
        results.postersDone = time();
      });
    }
    previousRecButton = recs.disabled;
  }
}).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
`;

const delays = { tmdb: 30, gemini: 350, poster: 20 };
const films = Array.from({ length: 5 }, (_, index) => ({
  title: `Recommendation ${String.fromCharCode(65 + index)}`, year: 2000,
  director: "Fixture Director", genres: ["Drama"],
}));
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwCGgAAAG0AQHQXSR+AAAAAElFTkSuQmCC", "base64",
);

function titleAt(index) {
  const alphabet = Array.from({ length: 3 }, (_, place) => String.fromCharCode(65 + Math.floor(index / 26 ** place) % 26));
  return `Fixture FilmCode${alphabet.reverse().join("")}`;
}

function makeMovie(title, year) {
  return {
    id: [...title].reduce((id, letter) => (id * 31 + letter.charCodeAt(0)) >>> 0, 0),
    title,
    release_date: `${year}-01-01`,
    overview: "A synthetic metadata record for the performance baseline.",
    poster_path: title.startsWith("Recommendation") ? `/${title.at(-1)}.png` : null,
  };
}

async function listen(server) {
  await new Promise((accept, reject) => server.once("error", reject).listen(0, "127.0.0.1", accept));
  return server.address().port;
}

async function fixtureProvider() {
  const state = { unavailable: false, tmdb: 0, gemini: 0, poster: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const json = (status, data) =>
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (url.pathname === "/tmdb") {
      state.tmdb++;
      await sleep(delays.tmdb);
      if (state.unavailable) return json(503, { message: "Fixture TMDB unavailable" });
      return json(200, { results: [makeMovie(url.searchParams.get("query"), url.searchParams.get("year") ?? "2000")] });
    }
    if (url.pathname === "/gemini") {
      state.gemini++;
      for await (const _chunk of request) { /* consume the request body */ }
      await sleep(delays.gemini);
      return json(200, { status: "completed", steps: [{ type: "model_output",
        content: [{ type: "text", text: JSON.stringify(films) }] }] });
    }
    if (url.pathname.startsWith("/poster/")) {
      state.poster++;
      await sleep(delays.poster);
      return response.writeHead(200, { "Content-Type": "image/png" }).end(pixel);
    }
    return json(404, {});
  });
  return { state, origin: `http://127.0.0.1:${await listen(server)}`, close: () => server.close() };
}

async function waitFor(label, check, timeout = 45000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(30);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect(port) {
  const endpoint = await waitFor("the WebView2 debugger", async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(500) });
      const targets = await response.json();
      return targets.find((target) => target.type === "page")?.webSocketDebuggerUrl;
    } catch {
      return null;
    }
  });
  const socket = new WebSocket(endpoint);
  await new Promise((accept, reject) => {
    socket.addEventListener("open", accept, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let commandId = 0;
  function send(method, params) {
    return new Promise((accept, reject) => {
      const id = ++commandId;
      const timeout = setTimeout(() => {
        socket.removeEventListener("message", receive);
        reject(new Error(`WebView2 did not respond to ${method}`));
      }, 5000);
      function receive(event) {
        const message = JSON.parse(event.data);
        if (message.id !== id) return;
        clearTimeout(timeout);
        socket.removeEventListener("message", receive);
        if (message.error || message.result?.exceptionDetails) {
          reject(new Error(JSON.stringify(message.error ?? message.result.exceptionDetails)));
        } else {
          accept(message.result);
        }
      }
      socket.addEventListener("message", receive);
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  return {
    close: () => socket.close(),
    send,
    evaluate: async (expression) =>
      (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value,
  };
}

async function verifyGrid(webview) {
  const last = "document.querySelector('.grid > article:last-child')";
  const isVisible = (selector) => webview.evaluate(`(() => {
    const item = ${last}.querySelector(${JSON.stringify(selector)});
    const bounds = item?.getBoundingClientRect();
    return Boolean(bounds && bounds.top >= 0 && bounds.bottom <= innerHeight);
  })()`);
  await webview.evaluate("document.querySelector('.recs-modal .close-button').click()");
  assert(await webview.evaluate(`!${last}.querySelector('.poster').checkVisibility({ contentVisibilityAuto: true })`));
  const fullHeight = await webview.evaluate("document.documentElement.scrollHeight");
  await webview.evaluate(`${last}.scrollIntoView({ block: 'end' })`);
  await waitFor("the last history card", () => isVisible(".card-body"), 3000);
  assert(Math.abs(await webview.evaluate("document.documentElement.scrollHeight") - fullHeight) <= 4);
  assert(await webview.evaluate(`(() => {
    const poster = ${last}.querySelector('.poster');
    const { width, height } = poster.getBoundingClientRect();
    return width > 0 && Math.abs(height / width - 1.5) < 0.02;
  })()`));
  await webview.send("Page.bringToFront");
  await webview.evaluate(`${last}.previousElementSibling.querySelector('.card-menu-trigger').focus()`);

  async function press(key, windowsVirtualKeyCode, text) {
    const event = { key, code: key, windowsVirtualKeyCode };
    await webview.send("Input.dispatchKeyEvent", text
      ? { ...event, type: "keyDown", text, unmodifiedText: text }
      : { ...event, type: "rawKeyDown" });
    await webview.send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
  }
  await press("Tab", 9);
  assert(await webview.evaluate(`document.activeElement === ${last}.querySelector('.poster')`));
  await press("Tab", 9);
  assert(await webview.evaluate(`document.activeElement === ${last}.querySelector('.link-tmdb-btn')`));
  await press("Tab", 9);
  const trigger = `${last}.querySelector('.card-menu-trigger')`;
  assert(await webview.evaluate(`document.activeElement === ${trigger}`));
  await waitFor("the focused movie menu button to become visible", () =>
    webview.evaluate(`Number(getComputedStyle(${trigger}).opacity) >= 0.99`), 3000);
  await press("Enter", 13, "\r");
  await waitFor("the movie menu to expand", () =>
    webview.evaluate(`${trigger}.getAttribute('aria-expanded') === 'true'`), 3000);
  await waitFor("the opened menu to be inside the viewport", () => isVisible(".card-dropdown-menu"), 3000);
  await waitFor("the open menu to receive pointer events", () => webview.evaluate(`(() => {
    const menu = ${last}.querySelector('.card-dropdown-menu');
    const { left, top, width, height } = menu.getBoundingClientRect();
    return menu.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  })()`), 3000);
  await press("Tab", 9);
  assert(await webview.evaluate(`document.activeElement === ${last}.querySelector('.dropdown-item')`));
  await press("Escape", 27);
  assert(await webview.evaluate(`document.activeElement === ${trigger} &&
    ${trigger}.getAttribute('aria-expanded') === 'false'`));

  await webview.send("Emulation.setDeviceMetricsOverride", { width: 580, height: 720, deviceScaleFactor: 1, mobile: false });
  await waitFor("the narrow viewport", () => webview.evaluate("innerWidth === 580"), 3000);
  await webview.evaluate(`${last}.scrollIntoView({ block: 'end' })`);
  await waitFor("the last history card at a narrow width", () => isVisible(".card-body"), 3000);
  assert(await webview.evaluate("document.documentElement.scrollWidth <= innerWidth"));
}

async function trial(provider, directory, { scenario, titles, plays, seeded, checkGrid }) {
  const executable = join(work, "goo-perf.exe");
  assert(existsSync(executable), "Prepare the benchmark binary first.");
  mkdirSync(directory, { recursive: true });
  const cache = join(directory, "cache.json");
  const log = join(directory, "watch.txt");
  writeFileSync(log, Array.from({ length: plays }, (_, index) => {
    const timestamp = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
    return `${timestamp}|C:/Fixture/${titleAt(index % titles).replaceAll(" ", ".")}.2000.mkv`;
  }).join("\n"));
  writeFileSync(join(directory, "settings.json"), JSON.stringify({ log_path: log, cache_path: cache }));
  if (seeded) {
    const entries = {};
    for (let index = 0; index < titles; index++) {
      const title = titleAt(index);
      entries[`${title.toLowerCase()}|2000`] = makeMovie(title, 2000);
    }
    writeFileSync(cache, JSON.stringify({ entries }));
  }

  const reserve = createServer();
  const port = await listen(reserve);
  await new Promise((accept) => reserve.close(accept));
  Object.assign(provider.state, {
    unavailable: scenario === "tmdb-503", tmdb: 0, gemini: 0, poster: 0,
  });
  const launch = Date.now();
  const child = spawn(executable, [], {
    cwd: directory, windowsHide: true, stdio: "ignore",
    env: {
      ...process.env,
      GOO_PERF_PROFILE: directory,
      GOO_PERF_PROVIDER: provider.origin,
      WEBVIEW2_USER_DATA_FOLDER: join(directory, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
      TMDB_API_KEY: "offline-fixture",
      GEMINI_API_KEY: "offline-fixture",
    },
  });
  let webview;
  try {
    webview = await connect(port);
    const read = () => webview.evaluate("window.gooPerf");
    const initial = await waitFor("first history render and metadata completion", async () => {
      const result = await read();
      return result?.firstFrame && result.historyDone && result;
    });
    assert.equal(initial.historyCards, titles);
    const initialDomNodes = await webview.evaluate("document.getElementsByTagName('*').length");
    const coldRequests = provider.state.tmdb;
    await webview.evaluate(`delete gooPerf.historyDone; gooPerf.warmStart = Date.now();
      document.querySelector('[title="Refresh History"]').click()`);
    const warm = await waitFor("warm history refresh", async () => {
      const result = await read();
      return result.historyDone && result;
    });
    const warmRequests = provider.state.tmdb - coldRequests;

    await webview.evaluate(`document.querySelector('[title="Curator Recommendations"]').click()`);
    await waitFor("the recommendation modal", () =>
      webview.evaluate(`Boolean(document.querySelector('[title="Refresh Recommendations"]'))`));
    await webview.evaluate(`gooPerf.recommendationsStart = Date.now();
      document.querySelector('[title="Refresh Recommendations"]').click()`);
    const recs = await waitFor("recommendations and optional artwork", async () => {
      const result = await read();
      return result.firstPicks && result.postersDone && result;
    });
    const recommendationRequests = provider.state.tmdb - coldRequests - warmRequests;
    assert.equal(provider.state.gemini, 1);
    assert.equal(recs.posterCount, scenario === "tmdb-503" ? 0 : 5);
    const native = readFileSync(join(directory, "history-native-ms.txt"), "utf8").trim().split(/\r?\n/).map(Number);
    assert.equal(native.length, 2);
    if (checkGrid) await verifyGrid(webview);
    return {
      scenario, titles, plays,
      firstCardsMs: initial.firstCards - launch,
      firstFrameMs: initial.firstFrame - launch,
      historyDomToFrameMs: initial.firstFrame - initial.firstCards,
      initialDomNodes,
      startupLongTasksMs: initial.longTasks,
      coldHistoryDoneMs: initial.historyDone - launch,
      coldHistoryNativeMs: native[0],
      coldTmdbRequests: coldRequests,
      warmHistoryMs: warm.historyDone - warm.warmStart,
      warmHistoryNativeMs: native[1],
      warmTmdbRequests: warmRequests,
      firstPicksMs: recs.firstPicks - recs.recommendationsStart,
      recommendationMetadataMs: recs.recommendationsDone - recs.firstPicks,
      recommendationArtworkMs: recs.postersDone - recs.recommendationsStart,
      decodedPosters: recs.posterCount,
      recommendationTmdbRequests: recommendationRequests,
      ...(checkGrid && { gridCheckPassed: true }),
    };
  } finally {
    webview?.close();
    child.kill();
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([new Promise((accept) => child.once("exit", accept)), sleep(3000)]);
    }
  }
}

async function benchmark() {
  const [repeats, selectedScenario, option] = process.argv.slice(3);
  assert(!option || option === "--check-grid", "Unknown benchmark option");
  const iterations = Number(repeats ?? 3);
  assert(Number.isInteger(iterations) && iterations > 0);
  const directory = join(work, "runs", `${Date.now()}-${process.pid}`);
  const provider = await fixtureProvider();
  const rows = [];
  try {
    const scenarios = [
      { scenario: "cold-then-warm", titles: 250, plays: 2000, seeded: false },
      { scenario: "tmdb-503", titles: 250, plays: 2000, seeded: false },
      { scenario: "large-seeded", titles: 1000, plays: 10000, seeded: true },
    ].filter(({ scenario }) => !selectedScenario || scenario === selectedScenario);
    assert(scenarios.length > 0, "Unknown benchmark scenario");
    for (let index = 0; index < iterations; index++) {
      for (const scenario of scenarios) {
        const result = await trial(provider, join(directory, `${scenario.scenario}-${index + 1}`), {
          ...scenario, checkGrid: index === 0 && option === "--check-grid",
        });
        console.log(JSON.stringify(result));
        rows.push(result);
      }
    }
  } finally {
    provider.close();
  }
  const output = join(directory, "results.json");
  const host = { architecture: arch(), windows: release(), cpu: cpus()[0]?.model };
  const revision = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  writeFileSync(output, JSON.stringify({ revision, host, delays, rows }, null, 2));
  console.log(output);
}

const mode = process.argv[2];
if (mode === "prepare") prepare();
else if (mode === "run") await benchmark();
else throw new Error("Use: node scripts/perf-baseline.mjs prepare|run");
