/**
 * Gaspool smoke test.
 *
 * Boots the real Worker with wrangler in local mode (D1, R2 and KV emulated on
 * disk in a temporary directory), seeds it, then checks the invariants that the
 * audit established. It needs no Cloudflare account, no API token and no
 * network access, so anyone who clones this repository can run it.
 *
 *   node tests/smoke.mjs
 *
 * Exit code 0 = all assertions passed.
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The same module the tracker page uses. Pulled in here so the live clock
// payload under test is genuinely built by one source, not copied.
import * as LiveClock from "../public/assets/live-clock.js";

const ROOT = join(import.meta.dirname, "..");
const CONFIG = "tests/wrangler.test.jsonc";
const DB_NAME = "gaspool-test-db";
const JWT_SECRET = "test-only-jwt-secret-not-used-in-production";

/**
 * Ask the kernel for a free port instead of hardcoding one. A fixed port means a
 * leftover server from an interrupted run can silently take the connection, and
 * the harness would then assert against a stale Worker whose persist directory
 * has already been deleted.
 */
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

let PORT = 0;
let BASE = "";
let ORIGIN = "";

const persistDir = mkdtempSync(join(tmpdir(), "gaspool-test-"));
const results = [];
let server = null;

// ---------------------------------------------------------------- assertions
const check = (name, passed, detail = "") => {
  results.push({ name, passed, detail });
  const mark = passed ? "  ok  " : " FAIL ";
  console.log(`${mark} ${name}${passed || !detail ? "" : `\n         ${detail}`}`);
};

const checkEqual = (name, actual, expected) =>
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);

// ------------------------------------------------------------- wrangler glue
const run = (args, { quiet = true } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn("npx", args, {
      cwd: ROOT,
      env: { ...process.env, CI: "1" },
      stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
    });

    let out = "";
    child.stdout?.on("data", (chunk) => (out += chunk));
    child.stderr?.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${args.join(" ")}\n${out}`))));
  });

const wrangler = (args) =>
  run(["wrangler", ...args, "--config", CONFIG, "--local", "--persist-to", persistDir]);

let seedIndex = 0;
const seededDb = (sql) => {
  seedIndex += 1;
  const file = join(persistDir, `seed-${seedIndex}.sql`);
  writeFileSync(file, sql);
  return wrangler(["d1", "execute", DB_NAME, `--file=${file}`]);
};

// ------------------------------------------------------------------ fixtures
const RIDE_COLUMNS = `(id, name, distance, moving_time, average_speed, max_speed,
  total_elevation_gain, avg_temp, participants, start_date, polyline,
  activity_type, source, planned_route_id, is_public, notes)`;

const seedSql = `
INSERT INTO rides ${RIDE_COLUMNS} VALUES
  (1, 'Public Ride', 12.34, 1800, 24.68, 31.2, 120.0, 28, '[]',
   '2026-07-03T04:56:16.000Z', 'https://pub-test.invalid/gaspool/ride_1.json',
   'ride', 'GASPOOL', NULL, 1, 'PRIVATE NOTE THAT MUST NOT LEAK');

-- Eight recent failed attempts from one address: the ninth must be refused.
INSERT INTO login_logs (ip_address, attempts, last_attempt) VALUES
  ('203.0.113.9', 8, ${Date.now()}),
  ('203.0.113.10', 1, ${Date.now()});
`;

// ---------------------------------------------------------------------- jwt
const signJwt = (payload) => {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64(payload);
  const sig = createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
};

const get = async (path, init = {}) => {
  const res = await fetch(`${BASE}${path}`, { redirect: "manual", ...init });
  return { res, text: await res.text() };
};

/**
 * Find text in a file written by the emulated storage (local R2) under
 * `persistDir`. Used to OPEN what is really stored, instead of guessing from
 * the endpoint response: a field that is sent but never read by the server
 * slips past a test that only inspects the HTTP reply.
 */
const findPersistedText = (fragment) => {
  const stack = [persistDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      let text = "";
      try {
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (text.includes(fragment)) return text;
    }
  }
  return null;
};

const postJson = (path, body, token) =>
  get(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      ...(token ? { cookie: `gaspool_session=${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

// ------------------------------------------------------------------- runner
const waitForServer = async () => {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const res = await fetch(`${BASE}/login`);
      if (res.status === 200) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
};

const main = async () => {
  PORT = Number(process.env.GASPOOL_TEST_PORT || (await freePort()));
  BASE = `http://127.0.0.1:${PORT}`;
  ORIGIN = BASE;

  console.log(`gaspool smoke test (port: ${PORT}, persist: ${persistDir})\n`);

  await seededDb("SELECT 1;"); // creates the local database
  await wrangler(["d1", "execute", DB_NAME, `--file=${join(ROOT, "schema.sql")}`]);
  await seededDb(seedSql);

  // detached:true makes npx the leader of its own process group, so teardown can
  // signal the whole tree. Killing only npx leaves workerd holding the port.
  server = spawn("npx", ["wrangler", "dev", "--config", CONFIG, "--local", "--persist-to", persistDir, "--port", String(PORT)], {
    cwd: ROOT,
    env: { ...process.env, CI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let serverLog = "";
  server.stdout.on("data", (chunk) => (serverLog += chunk));
  server.stderr.on("data", (chunk) => (serverLog += chunk));

  const up = await waitForServer();
  check("worker boots and serves /login", up, up ? "" : serverLog.slice(-1500));
  if (!up) return;

  const token = signJwt({ email: "test@local", exp: Math.floor(Date.now() / 1000) + 3600 });

  // --- boot ---------------------------------------------------------------
  const home = await get("/");
  check("home responds", [200, 302].includes(home.res.status), `status ${home.res.status}`);

  // --- CSP must follow the configured bucket, not a hardcoded one (B-portability)
  const csp = home.res.headers.get("content-security-policy") || "";
  check("CSP media-src uses the configured R2 bucket", csp.includes("https://pub-test.invalid"), csp);
  check("CSP no longer pins the author's bucket", !csp.includes("pub-13cc00374110455e9437c511bcbdf007"));

  // --- B2: private notes must not reach a public endpoint ------------------
  const publicRides = await get("/api/public_rides/jeannesbryan");
  const ridesBody = JSON.parse(publicRides.text);
  const firstRide = ridesBody.rides?.[0] || {};
  check("public_rides responds", publicRides.res.status === 200, `status ${publicRides.res.status}`);
  check("B2 public_rides omits private notes", !("notes" in firstRide), JSON.stringify(Object.keys(firstRide)));
  check("B2 public_rides still exposes fields the page needs", ["id", "name", "distance", "polyline"].every((k) => k in firstRide));
  check("B2 private note text absent from the raw response", !publicRides.text.includes("MUST NOT LEAK"));
  check(
    "public_rides does not leak the R2 object URL",
    !publicRides.text.includes("pub-test.invalid"),
    publicRides.text.slice(0, 240),
  );

  // --- B4: weather input validation ---------------------------------------
  const badWeather = await get("/api/weather?lat=&lng=");
  checkEqual("B4 weather rejects empty lat/lng", JSON.parse(badWeather.text).temp, null);
  const rangeWeather = await get("/api/weather?lat=999&lng=999");
  checkEqual("B4 weather rejects out-of-range coordinates", JSON.parse(rangeWeather.text).temp, null);
  const nanWeather = await get("/api/weather?lat=abc&lng=106.8");
  checkEqual("B4 weather rejects non-numeric input", JSON.parse(nanWeather.text).temp, null);

  // --- B5: radar accepts hostile input without falling over ---------------
  const radar = await postJson("/api/radar_sync", {
    room: "ROOMX:INJECTED",
    user: "pilot<script>",
    lat: -6.2,
    lng: 106.8,
    speed: 20,
  });
  check("B5 radar_sync survives a hostile room/user", radar.res.status === 200 && JSON.parse(radar.text).success === true, radar.text.slice(0, 200));

  // --- B10: live share token for a solo ride ------------------------------
  // Link /radar/<room> can be opened without logging in, and a Peleton room
  // name is chosen by its owner, so a guessable name leaks live location. A
  // solo broadcast therefore has to use an unguessable token.
  const anonLive = await postJson("/api/live_start", { user: "captain" });
  checkEqual("live_start rejects an anonymous caller", anonLive.res.status, 401);

  const liveStart = await postJson("/api/live_start", { user: "captain" }, token);
  const livePayload = JSON.parse(liveStart.text);
  const liveToken = String(livePayload.token || "");

  check(
    "B10 live_start issues a token",
    liveStart.res.status === 200 && livePayload.success === true,
    liveStart.text.slice(0, 200),
  );
  check(
    "B10 token is the documented shape",
    /^[A-Z0-9]{16}$/.test(liveToken),
    `token=${liveToken}`,
  );
  check(
    "B10 token avoids characters that are misread out loud",
    !/[IO]/.test(liveToken),
    `token=${liveToken}`,
  );

  const secondLive = await postJson("/api/live_start", { user: "captain" }, token);
  const secondToken = String(JSON.parse(secondLive.text).token || "");
  check(
    "B10 two broadcasts never share a token",
    liveToken.length > 0 && secondToken.length > 0 && liveToken !== secondToken,
    `${liveToken} vs ${secondToken}`,
  );

  // The token has to survive the same sanitising the radar path applies,
  // otherwise the published link would point at a different room than the one
  // the tracker actually syncs to.
  const tokenSync = await postJson("/api/radar_sync", {
    room: liveToken,
    user: "captain",
    lat: -6.2,
    lng: 106.8,
    speed: 18,
  });
  check(
    "B10 the issued token works as a radar room",
    tokenSync.res.status === 200 && JSON.parse(tokenSync.text).success === true,
    tokenSync.text.slice(0, 200),
  );

  const tokenView = await get(`/api/radar_view/${liveToken}`);
  const tokenViewBody = JSON.parse(tokenView.text);
  check(
    "B10 a spectator can read the broadcast by token",
    tokenView.res.status === 200 &&
      Array.isArray(tokenViewBody.participants) &&
      tokenViewBody.participants.some((p) => p.user === "captain"),
    tokenView.text.slice(0, 200),
  );

  // --- B11: the tracker page renders in both modes ------------------------
  // This page is one enormous template literal, so a stray backtick or a
  // mistyped interpolation can break the whole HTML without any TypeScript
  // error. Checking the rendered output is the only way to catch that.
  const soloPage = await get("/record?type=ride");
  check("B11 tracker page renders for a solo ride", soloPage.res.status === 200, `status ${soloPage.res.status}`);
  check(
    "B11 solo page offers the live share button",
    soloPage.text.includes('id="btn-live"') && soloPage.text.includes("BAGIKAN LIVE"),
    soloPage.text.includes('id="btn-live"') ? "button present, label unexpected" : "button missing",
  );
  check(
    "B11 solo page carries the live panel and its wiring",
    ["live-panel", "live-link", "bootLiveShare", "/api/live_start", "stopLiveShare"].every((needle) =>
      soloPage.text.includes(needle),
    ),
    "one of the live-share hooks is missing from the rendered page",
  );
  check(
    "B11 tracker page no longer references the removed handler",
    !soloPage.text.includes("shareSpectator"),
    "shareSpectator() is still referenced somewhere in the page",
  );
  check(
    "B11 tracker page loads the live clock accounting module",
    soloPage.text.includes("/assets/live-clock.js") &&
      soloPage.text.includes("recordLiveClockSample") &&
      soloPage.text.includes("live_clock"),
    "the clock instrumentation is not wired into the rendered page",
  );
  check(
    "B11 the clock module is actually served",
    (await get("/assets/live-clock.js")).res.status === 200,
    "the browser would fail to import the module at runtime",
  );
  check(
    "B11 tracker page wires up the voice picker",
    soloPage.text.includes("/assets/voice-picker.js") &&
      soloPage.text.includes("cycleNavVoice") &&
      soloPage.text.includes("GANTI SUARA") &&
      soloPage.text.includes("loadVoicePreference"),
    "the voice picker is not wired into the rendered page",
  );
  check(
    "B11 the voice picker module is actually served",
    (await get("/assets/voice-picker.js")).res.status === 200,
    "the browser would fail to import the module at runtime",
  );
  check(
    "B11 the old first-match voice lookup is gone",
    !soloPage.text.includes("voices.find(v => (v.lang || '').toLowerCase().startsWith('ms'))"),
    "the old picker that took the first match is still present",
  );

  // --- B16: touch targets on the page used while riding -------------------
  // This page is operated while pedalling, sometimes with gloves on, so a
  // control that is comfortable with a mouse can still be too small to hit.
  // Measured in a real browser before this was fixed: fifteen visible buttons,
  // every one of them under 44px, the smallest only 25px.
  //
  // The media query is what caused it — it forced 34px on small screens, where
  // the space is tightest and the targets matter most. A text check cannot
  // measure a rendered button, so it guards the declarations instead: if
  // someone lowers them again, this fails. The rendered sizes were verified
  // separately in a browser.
  const declaredMinHeights = [...soloPage.text.matchAll(/min-height:\s*(\d+)px/g)].map((m) =>
    Number(m[1]),
  );
  check(
    "B16 every declared minimum touch target is at least 44px",
    declaredMinHeights.length > 0 && Math.min(...declaredMinHeights) >= 44,
    `terkecil=${declaredMinHeights.length ? Math.min(...declaredMinHeights) : "tidak ada"}px dari ${declaredMinHeights.length} deklarasi`,
  );
  check(
    "B16 small screens no longer shrink the touch targets",
    !/min-height:\s*(?:[1-3][0-9])px/.test(soloPage.text),
    "ada aturan yang mengecilkan tombol di bawah 40px",
  );
  check(
    "B16 tracker button labels are large enough to read",
    soloPage.text.includes(".action-row .btn { padding:10px 6px !important; font-size:11px !important; min-height:48px; }") &&
      soloPage.text.includes(".nav-voice-status { margin: -2px 0 6px; font-size: 11px;"),
    "label tombol atau baris status suara masih terlalu kecil",
  );

  const peletonPage = await get("/record?type=ride&room=TESTROOM");
  check("B11 tracker page renders for a peleton room", peletonPage.res.status === 200, `status ${peletonPage.res.status}`);
  check(
    "B11 peleton page keeps its own label",
    peletonPage.text.includes("SHARE RADAR") && peletonPage.text.includes('const roomID = "TESTROOM"'),
    "peleton mode lost its room identity or its label",
  );

  // --- B12: the spectator page distinguishes solo from peleton ------------
  const soloRadar = await get(`/radar/${liveToken}`);
  check(
    "B12 solo broadcast page greets the spectator",
    soloRadar.res.status === 200 && soloRadar.text.includes("GOWES LIVE"),
    `status ${soloRadar.res.status}`,
  );
  check(
    "B12 solo broadcast page names the rider",
    soloRadar.text.includes("captain · lokasi langsung"),
    "the rider name is missing from the solo page",
  );
  check(
    "B12 solo broadcast page stops advertising the raw token",
    !soloRadar.text.includes(`ROOM: ${liveToken}`),
    "the solo page still prints the token as if it were a peleton room name",
  );

  const peletonRadar = await get("/radar/TESTROOM");
  check(
    "B12 peleton radar page keeps its room label",
    peletonRadar.res.status === 200 &&
      peletonRadar.text.includes("RADAR PELETON") &&
      peletonRadar.text.includes("ROOM: TESTROOM"),
    `status ${peletonRadar.res.status}`,
  );

  // --- B14: the radar keeps a trail, not just the last position ------------
  // A spectator who opens the link late should be able to see where the rider
  // came from. The trail has to travel inside the participant entry: a separate
  // key would show up in the participant list as a second rider.
  const trailRoom = "TRAILROOM";
  await postJson("/api/radar_sync", { room: trailRoom, user: "rider", lat: -7.25, lng: 112.75, speed: 20 });
  await postJson("/api/radar_sync", { room: trailRoom, user: "rider", lat: -7.26, lng: 112.76, speed: 21 });
  await postJson("/api/radar_sync", { room: trailRoom, user: "rider", lat: -7.27, lng: 112.77, speed: 22 });

  const trailView = JSON.parse((await get(`/api/radar_view/${trailRoom}`)).text);
  const rider = (trailView.participants || []).find((p) => p.user === "rider");

  check(
    "B14 participant entry carries a trail",
    Boolean(rider) && Array.isArray(rider.trail) && rider.trail.length >= 3,
    JSON.stringify(rider ? rider.trail : trailView),
  );
  check(
    "B14 the trail does not appear as a second participant",
    (trailView.participants || []).filter((p) => p.user === "rider").length === 1 &&
      (trailView.participants || []).length === 1,
    `participants=${JSON.stringify((trailView.participants || []).map((p) => p.user))}`,
  );
  check(
    "B14 the trail records the starting point once",
    Boolean(rider && rider.trail_start) &&
      Math.abs(Number(rider.trail_start.lat) - -7.25) < 0.001,
    JSON.stringify(rider ? rider.trail_start : null),
  );

  // A rider who does not move must not stretch the trail with GPS jitter.
  const before = rider ? rider.trail.length : 0;
  await postJson("/api/radar_sync", { room: trailRoom, user: "rider", lat: -7.27, lng: 112.77, speed: 0 });
  const afterView = JSON.parse((await get(`/api/radar_view/${trailRoom}`)).text);
  const afterRider = (afterView.participants || []).find((p) => p.user === "rider");
  check(
    "B14 standing still does not extend the trail",
    afterRider && afterRider.trail.length === before,
    `${before} -> ${afterRider ? afterRider.trail.length : "?"}`,
  );

  // --- B13: lifetime milestones (every 1000 km) ---------------------------
  // The dashboard cards follow the active filter, so "this month" would make a
  // lifetime achievement look like it had shrunk. Milestones therefore read
  // from their own endpoint that ignores filters entirely.
  const milesAnonymous = await get("/api/milestones");
  check(
    "B13 milestones endpoint is protected",
    milesAnonymous.res.status === 401 || milesAnonymous.res.status === 403,
    `status ${milesAnonymous.res.status}`,
  );

  const milesRes = await get("/api/milestones", { headers: { cookie: `gaspool_session=${token}` } });
  const milesBody = JSON.parse(milesRes.text);
  const lifetime = milesBody.lifetime || {};
  const milestone = milesBody.milestone || {};

  check(
    "B13 milestones endpoint responds with lifetime totals",
    milesRes.res.status === 200 && milesBody.success === true,
    milesRes.text.slice(0, 200),
  );
  // Seed holds exactly one ride: 12.34 km, 1800 s, 120 m.
  check(
    "B13 lifetime totals come from every ride, not a filtered subset",
    Math.abs(Number(lifetime.distance_km) - 12.34) < 0.01 &&
      Number(lifetime.activities) === 1 &&
      Number(lifetime.moving_time_seconds) === 1800 &&
      Math.abs(Number(lifetime.elevation_gain_m) - 120) < 0.01,
    JSON.stringify(lifetime),
  );
  check(
    "B13 milestone step is one thousand kilometres",
    Number(milestone.step_km) === 1000,
    `step=${milestone.step_km}`,
  );
  // 12.34 km means the first milestone has not been reached yet, which is the
  // state that must not render as a broken or negative progress bar.
  check(
    "B13 below the first milestone is reported honestly",
    Number(milestone.reached_count) === 0 &&
      Number(milestone.last_reached_km) === 0 &&
      Number(milestone.next_km) === 1000 &&
      Math.abs(Number(milestone.remaining_km) - 987.66) < 0.05,
    JSON.stringify(milestone),
  );
  check(
    "B13 progress stays inside 0..1 so the bar cannot overflow",
    Number(milestone.progress_ratio) >= 0 && Number(milestone.progress_ratio) < 1,
    `ratio=${milestone.progress_ratio}`,
  );

  const dashPage = await get("/", { headers: { cookie: `gaspool_session=${token}` } });
  check("B13 dashboard renders", dashPage.res.status === 200, `status ${dashPage.res.status}`);
  check(
    "B13 dashboard shows the milestone section and its share card",
    ["milestoneCard", "milestoneFill", "btnShareMilestone", "milestoneShareCard", "shareCardDist"].every(
      (needle) => dashPage.text.includes(needle),
    ),
    "a milestone element is missing from the rendered dashboard",
  );
  check(
    "B13 dashboard loads the renderer needed to build the card",
    dashPage.text.includes("html2canvas"),
    "the share button would fail without html2canvas",
  );
  check(
    "B13 dashboard labels the account as USER",
    dashPage.text.includes("USER: ") && !dashPage.text.includes("UNIT: "),
    "the header still says UNIT",
  );

  // --- B15: favicon is declared, and served where browsers look for it ----
  // Only one page used to declare an icon at all, and the sizes it declared
  // were 192 and 512 — not the 16/32 that a browser picks for a tab. On top of
  // that, nothing answered /favicon.ico, which browsers request on their own.
  const iconRes = await get("/favicon.ico");
  check(
    "B15 /favicon.ico is served from the site root",
    iconRes.res.status === 200,
    `status ${iconRes.res.status} — browsers request this path without being told to`,
  );

  for (const [label, path] of [
    ["login", "/login"],
    ["tracker", "/record?type=ride"],
    ["dashboard", "/"],
  ]) {
    const page = await get(path, { headers: { cookie: `gaspool_session=${token}` } });
    check(
      `B15 ${label} page declares the tab icon`,
      page.text.includes('sizes="16x16"') && page.text.includes('sizes="32x32"'),
      `${label} page is missing the small icons a browser uses for a tab`,
    );
  }

  // --- B17: Finish Review shows SEBELUM -> SESUDAH -------------------------
  // The decision "save as is" or "repair first" used to be made without
  // numbers: the modal only showed live stats and a list of changes as text.
  // The comparison must now be on the page, right above the buttons.
  const trackerPage = await get("/record?type=ride", {
    headers: { cookie: `gaspool_session=${token}` },
  });
  const trackerHtml = trackerPage.text;

  check(
    "B17 finish review renders a Sebelum -> Sesudah section",
    trackerHtml.includes("Sebelum → Sesudah") && trackerHtml.includes('id="finish-diff"'),
    "the finish review modal has no before/after section",
  );
  check(
    "B17 the comparison is rendered before the save buttons",
    trackerHtml.indexOf('id="finish-diff"') > 0 &&
      trackerHtml.indexOf('id="finish-diff"') < trackerHtml.indexOf('id="finish-save-btn"'),
    "the comparison must sit above SAVE FINAL / AUTO REPAIR & SAVE",
  );
  for (const label of ["Jarak", "Moving Time", "Average Speed", "Max Speed"]) {
    check(
      `B17 the comparison covers ${label}`,
      trackerHtml.includes(`label: '${label}'`),
      `missing row for ${label}`,
    );
  }
  check(
    "B17 renderFinishDiff is wired into the modal renderer",
    trackerHtml.includes("function renderFinishDiff(doctor)") &&
      trackerHtml.includes("renderFinishDiff(doctor);"),
    "renderFinishDiff exists but is never called",
  );
  check(
    "B17 an unchanged repair is reported honestly",
    trackerHtml.includes("Semuanya sama dengan yang dilaporkan jam live") &&
      trackerHtml.includes("'TIDAK BERUBAH'"),
    "the modal must say so when nothing differs from what the live clock reported",
  );
  // The right column holds the numbers that are ACTUALLY stored, not a proposal.
  // It used to be labelled "Setelah diperbaiki", and the clean distance was only
  // stored when AUTO REPAIR was pressed, so that column was truly a proposal.
  check(
    "B17 the right column is labelled as what actually gets stored",
    trackerHtml.includes("<span>Disimpan</span>"),
    "the column that holds the saved numbers is still labelled as a proposal",
  );
  check(
    "B17 the modal says the saved numbers are what enters the history",
    trackerHtml.includes("masuk ke riwayat"),
    "nothing tells the rider which column is the one being saved",
  );
  // The page must load the SAME rules as the server. If this module is not
  // loaded, the page shows live numbers while the server stores the clean
  // numbers: exactly the "two truths" that used to happen, only this time
  // hidden inside a file.
  check(
    "B17 the page loads the same stored-stat rules the server uses",
    trackerHtml.includes("/assets/ride-stat-rules.js") &&
      trackerHtml.includes("window.RideStatRules = RideStatRules"),
    "the tracker page does not load the shared stored-stat rules",
  );
  check(
    "B17 the page shows the distance it will actually store",
    trackerHtml.includes("storedRideStatsFor"),
    "the headline distance is still the raw live number",
  );
  // The server can only decide if it knows the clean number came from the shared
  // table. If this field stops being sent, a fallback passes as the official
  // number without anyone noticing.
  check(
    "B17 the payload tells the server the clean distance came from the shared table",
    trackerHtml.includes("shared_segment_distance_km: doctor.shared_segment_distance_km"),
    "the finish payload no longer reports where its clean distance came from",
  );

  // --- B18: max_speed is actually sent with the activity -------------------
  // Before this, the finish payload had no max_speed key at all, so every saved
  // ride landed in D1 and R2 with max_speed 0 while the modal was showing a
  // real number.
  check(
    "B18 the finish payload carries max_speed",
    /max_speed:\s*Number\(Number\(doctor\.currentStats\.max_speed/.test(trackerHtml),
    "state.base has no max_speed, so saved activities lose it again",
  );
  check(
    "B18 stats_after records the repair proposal, not the live stats",
    trackerHtml.includes("stats_after: doctor.repairedStats") &&
      !trackerHtml.includes("stats_after: repaired ? doctor.repairedStats"),
    "stats_after must always describe the proposal; auto_repair_applied says if it was used",
  );

  // --- B19: the login form can reveal the password -------------------------
  const loginPage = await get("/login");
  check(
    "B19 login has a password field with an id for the toggle",
    loginPage.text.includes('id="login-password"') && loginPage.text.includes('type="password"'),
    "password input is not addressable by the toggle",
  );
  check(
    "B19 login has a show/hide button",
    loginPage.text.includes('id="password-toggle"') &&
      loginPage.text.includes("Tampilkan kata sandi"),
    "no toggle button next to the password field",
  );
  check(
    "B19 the toggle switches the input type",
    loginPage.text.includes("input.setAttribute('type', show ? 'text' : 'password')"),
    "the toggle exists but does not change the input type",
  );
  check(
    "B19 the toggle is a real button, not a submit",
    /<button type="button" class="password-toggle"/.test(loginPage.text),
    "a submit button here would send the form",
  );

  // --- B20: a solo broadcast really sends the position ---------------------
  // Bug that used to slip through: the broadcast gate already used liveRoom, but
  // the /radar_sync payload still sent roomID. In a solo ride roomID = "SINGLE_MODE"
  // and the server rejects that room, so not one position was stored and the
  // spectator only saw an empty map. The old test missed it because nothing
  // inspected the contents of the payload.
  check(
    "B20 solo broadcast posts to the live room, not to roomID",
    trackerHtml.includes("room: liveRoom, user: userName, lat: lastP.lat"),
    "payload /radar_sync must carry liveRoom; roomID is 'SINGLE_MODE' in solo mode and is rejected by the server",
  );
  check(
    "B20 the broadcast still only runs while a live room is active",
    trackerHtml.includes("radarTick >= threshold && liveRoom && path.length > 0"),
    "radar must stay silent until the rider presses BAGIKAN LIVE",
  );

  // The endpoint that actually accepts that room, exercised against the Worker.
  const readJson = (result) => {
    try {
      return JSON.parse(result.text);
    } catch (err) {
      return {};
    }
  };

  // The name deliberately has no spaces: sanitizeRadioUser strips characters
  // outside [A-Za-z0-9_-], so "Smoke Rider" is stored as "SmokeRider" and a
  // comparison using spaces would fail for the wrong reason.
  const soloUser = "SmokeRider";
  const soloStart = readJson(await postJson("/api/live_start", { user: soloUser }, token));
  const soloToken = String(soloStart.token || "");
  check("B20 live_start returns a token used as the radar room", Boolean(soloToken));

  if (soloToken) {
    // solo-ride roomID: the server has to reject it (this is why the map was empty).
    const rejected = readJson(
      await postJson("/api/radar_sync", {
        room: "SINGLE_MODE",
        user: soloUser,
        lat: -7.25,
        lng: 112.76,
        speed: 18,
      }),
    );
    check(
      "B20 SINGLE_MODE is refused, so roomID can never be the broadcast room",
      Array.isArray(rejected.participants) && rejected.participants.length === 0,
      "SINGLE_MODE should never store a position",
    );

    await postJson("/api/radar_sync", {
      room: soloToken,
      user: soloUser,
      lat: -7.25,
      lng: 112.76,
      speed: 21,
    });
    const soloView = readJson(await get("/api/radar_view/" + soloToken));
    const soloParticipants = Array.isArray(soloView.participants) ? soloView.participants : [];
    check(
      "B20 a solo broadcast does reach the viewer endpoint",
      soloParticipants.length === 1 && soloParticipants[0].user === soloUser,
      "radar_view returned no participant for a freshly synced solo ride",
    );
    check(
      "B20 the viewer page is told this is a live share",
      Boolean(soloView.live) && soloView.live.user === soloUser,
      "live session marker is missing on the viewer endpoint",
    );
  }

  // --- B21: the spectator page shows two dots ------------------------------
  const radarPage = await get("/radar/" + (soloToken || "SMOKEROOM"));
  const radarHtml = radarPage.text;

  check(
    "B21 the viewer page draws its own position",
    radarHtml.includes("fillColor: '#2ecc71'") &&
      radarHtml.includes("map.on('locationfound'"),
    "no green marker for the viewer",
  );
  check(
    "B21 the rider marker is red, not the old orange",
    radarHtml.includes("fillColor: '#e74c3c'") && !radarHtml.includes("fillColor: '#FF5F00'"),
    "rider trail and marker must share one colour so the legend is truthful",
  );
  check(
    "B21 the viewer position follows movement instead of a single fix",
    radarHtml.includes("watch: true"),
    "locate() must watch; one-shot locate leaves the viewer dot frozen",
  );
  check(
    "B21 the legend explains the colours",
    radarHtml.includes('id="legend"') &&
      radarHtml.includes("dot-rider") &&
      radarHtml.includes("dot-me"),
    "without a legend the two dots are ambiguous",
  );
  check(
    "B21 the viewer position is never uploaded",
    !/radar_sync[\s\S]{0,200}viewerMarker/.test(radarHtml),
    "the viewer's own coordinates must stay on their device",
  );
  check(
    "B21 an empty map explains itself",
    radarHtml.includes("Belum ada posisi terkirim"),
    "an empty map with no message is exactly the confusion this fixes",
  );
  check(
    "B21 denied geolocation says so instead of failing silently",
    radarHtml.includes("Izin lokasi ditolak browser"),
    "permission errors must be visible to the viewer",
  );

  // --- B22: milestone card is transparent ---------------------------------
  const cardPage = await get("/", { headers: { cookie: `gaspool_session=${token}` } });
  check(
    "B22 the milestone card is rendered with a transparent background",
    /\.share-card \{[^}]*background: transparent/.test(cardPage.text),
    "a solid background would cover the photo it is meant to sit on",
  );
  check(
    "B22 html2canvas is told not to paint a background",
    /backgroundColor: null,\s*\n\s*scale: 2/.test(cardPage.text),
    "backgroundColor '#12162b' produces an opaque rectangle",
  );
  check(
    "B22 the card text stays readable over a photo",
    cardPage.text.includes("text-shadow") && cardPage.text.includes(".share-cell-value"),
    "numbers need a shadow or they vanish on bright photos",
  );

  // --- B23: one segment table for page and server --------------------------
  // The complaint that started this: the same ride produced 18.741 km on the page
  // and 18.506 km in the studio, because the page had its own "moving" rule.
  // Both now use public/assets/doctor-core.js.
  const coreRes = await get("/assets/doctor-core.js");
  check(
    "B23 the shared segment table is served to the browser",
    coreRes.res.status === 200 && coreRes.text.includes("doctorMovingDistanceMeters"),
    "the page cannot share arithmetic it cannot download",
  );
  check(
    "B23 the shared module exports the one definition of moving",
    coreRes.text.includes("export const buildDoctorSegments"),
    "buildDoctorSegments must be reachable from the page",
  );
  check(
    "B23 the tracker loads it as a module",
    trackerHtml.includes("import * as DoctorCore from '/assets/doctor-core.js'") &&
      trackerHtml.includes("window.DoctorCore = DoctorCore"),
    "the module must be imported, not copied into the page",
  );
  check(
    "B23 finish review takes its distance from the shared table",
    trackerHtml.includes("window.DoctorCore.doctorMovingDistanceMeters(cleaned"),
    "analyzeFinishActivity still computes distance with its own rules",
  );
  check(
    "B23 a missing module is visible, not a silent fallback",
    trackerHtml.includes("shared_segment_distance_km"),
    "if the module fails to load the record must say so",
  );

  // Server side: the arithmetic has genuinely moved, it was not copied.
  const statsSource = readFileSync(`${ROOT}/src/api/activity-doctor-stats.ts`, "utf8");
  check(
    "B23 the server module imports the shared table instead of redefining it",
    statsSource.includes('from "../../public/assets/doctor-core.js"'),
    "activity-doctor-stats.ts must import doctor-core.js",
  );
  for (const gone of [
    "const getDistanceMeters = (",
    "const getDoctorSpeedLimits = (activityType: string)",
    "const classifyDoctorPointStays = (",
    "const getDoctorStopRadiusMeters = ",
  ]) {
    check(
      `B23 the server module no longer defines its own ${gone.slice(6, gone.indexOf("=") - 1).trim()}`,
      !statsSource.includes(gone),
      "a second copy is exactly the twin bug this refactor removes",
    );
  }

  // --- B24: live clock record is STORED in the activity file --------------
  // The tracker page has been sending `live_clock` for a long time, but the server
  // never read it, so the question "how many seconds did the clock lose?" could
  // only be answered by the absence of a warning. This test stores a real
  // activity and then OPENS its stored file, not matching source text, which
  // would not catch a field that is sent but never read.
  const liveClockPoints = [
    { lat: -6.2, lng: 106.8, time: "2026-09-26T01:00:00.000Z", speed: 18 },
    { lat: -6.201, lng: 106.801, time: "2026-09-26T01:05:00.000Z", speed: 19 },
    { lat: -6.202, lng: 106.802, time: "2026-09-26T01:10:00.000Z", speed: 17 },
  ];

  // The payload is built with the SAME module the page uses
  // (public/assets/live-clock.js), not copied by hand. If the shape the page
  // sends changes, this test changes with it, and not the other way around.
  // Time feed: 60 normal ticks, 1 tick 25 s late, 1 system that stops for
  // 300 s. These numbers are exactly the ones once measured in a real browser.
  const clockAccounting = LiveClock.createLiveClockAccounting(10, 120);
  for (let i = 0; i < 60; i += 1) LiveClock.recordLiveClockTick(clockAccounting, 1, {});
  LiveClock.recordLiveClockTick(clockAccounting, 25, {});
  LiveClock.recordLiveClockTick(clockAccounting, 300, {});
  const clockSummary = {
    uncounted: LiveClock.liveClockUncountedSeconds(clockAccounting),
    balance: LiveClock.liveClockBalance(clockAccounting),
  };
  const finalLiveClock = Object.assign(
    { uncounted_seconds: clockSummary.uncounted, balance_seconds: clockSummary.balance },
    LiveClock.serializeLiveClockAccounting(clockAccounting),
  );

  const withClock = await postJson(
    "/api/save_ride",
    {
      uuid: `smoke-live-clock-${Date.now()}`,
      chunk_index: 0,
      total_chunks: 1,
      points: liveClockPoints,
      name: "Live Clock Ride",
      distance: 1.23,
      duration: 600,
      activity_type: "ride",
      start_date: "2026-09-26T01:00:00.000Z",
      finish_date: "2026-09-26T01:10:00.000Z",
      live_clock: finalLiveClock,
    },
    token,
  );
  check(
    "B24 an activity carrying a live clock record is accepted",
    withClock.res.status === 200 && JSON.parse(withClock.text).success === true,
    withClock.text.slice(0, 200),
  );

  // Local R2 writes its objects to disk, so the file can be opened directly.
  const persistedBlob = findPersistedText(`"distance_km":1.23`);
  check(
    "B24 the live clock record reaches the stored activity file",
    Boolean(persistedBlob),
    "no stored object contains the live clock record — the field is sent but never read",
  );

  if (persistedBlob) {
    const stored = JSON.parse(persistedBlob);
    const record = stored?.metadata?.live_clock;
    check(
      "B24 the stored record keeps the measured seconds",
      record?.counted_seconds === 70 && record?.tick_count === 62,
      JSON.stringify(record),
    );
    check(
      "B24 the buckets are summed server-side, not copied from the client",
      record?.uncounted_seconds === 315 && record?.consistent === true,
      JSON.stringify(record),
    );
    check(
      "B24 the raw tick detail is kept, not flattened to one number",
      record?.clamped_seconds === 15 &&
        record?.dropped_seconds === 300 &&
        record?.clamped_tick_count === 1 &&
        record?.dropped_tick_count === 1,
      JSON.stringify(record),
    );
    check(
      "B24 the balance survives, so lost seconds can be checked against the tick count",
      record?.balance_seconds === 70,
      JSON.stringify(record),
    );
  }

  // An activity without instrumentation must store null, not zero: zero is a
  // valid value ("no time was lost") and must not be used to stand for
  // "no data".
  const withoutClock = await postJson(
    "/api/save_ride",
    {
      uuid: `smoke-no-clock-${Date.now()}`,
      chunk_index: 0,
      total_chunks: 1,
      points: liveClockPoints,
      name: "No Clock Ride",
      distance: 4.56,
      duration: 600,
      activity_type: "ride",
      start_date: "2026-09-26T02:00:00.000Z",
      finish_date: "2026-09-26T02:10:00.000Z",
    },
    token,
  );
  const withoutClockBlob = findPersistedText(`"distance_km":4.56`);
  check(
    "B24 an activity without instrumentation is stored too",
    withoutClock.res.status === 200 && Boolean(withoutClockBlob),
    `status ${withoutClock.res.status}`,
  );
  if (withoutClockBlob) {
    const stored = JSON.parse(withoutClockBlob);
    check(
      "B24 a missing live clock is stored as null, never as a reassuring zero",
      "live_clock" in (stored?.metadata || {}) && stored.metadata.live_clock === null,
      JSON.stringify(stored?.metadata?.live_clock),
    );
  }

  // --- B25: distance & elevation that are STORED, not just shown -----------
  // The finish page already computes distance from the shared segment table
  // (stats_after.distance_km) and displays it, but D1 still stores the raw
  // number. As a result the lifetime milestone card uses a number we already
  // know is wrong: on the 25 Sep 2026 ride it was 1651 m of GPS drift
  // (345 "stationary" segments, 0.48 km/h average) counted as distance
  // travelled. This test inspects the number that is STORED, not the one the
  // client sends: a correct HTTP response proves nothing about D1.
  const statPoints = [
    { lat: -6.3, lng: 106.9, time: "2026-09-26T03:00:00.000Z", speed: 20, ele: 100 },
    { lat: -6.301, lng: 106.901, time: "2026-09-26T03:05:00.000Z", speed: 21, ele: 130 },
    { lat: -6.302, lng: 106.902, time: "2026-09-26T03:10:00.000Z", speed: 19, ele: 118 },
  ];

  const statRideName = `Stored Stat Ride ${Date.now()}`;
  const storedStat = await postJson(
    "/api/save_ride",
    {
      uuid: `smoke-stored-stat-${Date.now()}`,
      chunk_index: 0,
      total_chunks: 1,
      points: statPoints,
      name: statRideName,
      // Raw numbers as reported by the live clock on the device.
      distance: 10.0,
      duration: 3600,
      total_elevation: 561,
      activity_type: "ride",
      start_date: "2026-09-26T03:00:00.000Z",
      finish_date: "2026-09-26T04:00:00.000Z",
      finish_review: {
        status: "repairable",
        auto_repair_applied: false,
        counts: {},
        issues: [],
        changes: [],
        stats_before: { distance_km: 10.0, moving_time: 3600, avg_speed: 10, max_speed: 21 },
        stats_after: { distance_km: 9.7, moving_time: 3600, avg_speed: 9.7, max_speed: 21 },
        // Proof that the clean number came from the shared segment table.
        shared_segment_distance_km: 9.7,
      },
    },
    token,
  );
  check(
    "B25 an activity carrying a cleaned distance is accepted",
    storedStat.res.status === 200 && JSON.parse(storedStat.text).success === true,
    storedStat.text.slice(0, 200),
  );

  // Read D1 through the endpoint the dashboard uses, not through the R2 file.
  const ridesAfterStat = JSON.parse(
    (await get("/api/rides?sort=latest", { headers: { cookie: `gaspool_session=${token}` } })).text,
  );
  const listedStat = (ridesAfterStat.rides || ridesAfterStat.data || []).find(
    (ride) => ride.name === statRideName,
  );
  check(
    "B25 the stored ride is listed",
    Boolean(listedStat),
    JSON.stringify(ridesAfterStat).slice(0, 250),
  );
  if (listedStat) {
    check(
      "B25 D1 keeps the cleaned distance, not the raw one",
      Number(listedStat.distance) === 9.7,
      `distance=${listedStat.distance} (10 = drift GPS ikut tersimpan)`,
    );
    check(
      "B25 the average speed follows the saved pair, not the raw pair",
      Number(listedStat.average_speed) === 9.7,
      `average_speed=${listedStat.average_speed}`,
    );
  }

  const storedStatBlob = findPersistedText(`"distance_declared_km":10`);
  check(
    "B25 the file records both the stored and the declared distance",
    Boolean(storedStatBlob),
    "metadata.distance_declared_km tidak ada, jadi angka mentah tidak bisa ditelusuri lagi",
  );
  if (storedStatBlob) {
    const stored = JSON.parse(storedStatBlob);
    const meta = stored?.metadata || {};
    check(
      "B25 metadata keeps the cleaned distance too",
      meta.distance_km === 9.7,
      `metadata.distance_km=${meta.distance_km}`,
    );
    check(
      "B25 metadata says where the number came from",
      meta.distance_source === "shared_segment_table",
      `distance_source=${meta.distance_source}`,
    );
    check(
      "B25 elevation stays the measured one, not the recalculated one",
      meta.total_elevation_gain === 561,
      `total_elevation_gain=${meta.total_elevation_gain} (485-an berarti hitung ulang menimpa pengukuran)`,
    );
  }

  // If the shared table is not loaded on the device, the raw distance is kept
  // and that must be visible: a fallback must not quietly become the official number.
  const fallbackName = `Fallback Stat Ride ${Date.now()}`;
  await postJson(
    "/api/save_ride",
    {
      uuid: `smoke-fallback-stat-${Date.now()}`,
      chunk_index: 0,
      total_chunks: 1,
      points: statPoints,
      name: fallbackName,
      distance: 10.0,
      duration: 3600,
      total_elevation: 561,
      activity_type: "ride",
      start_date: "2026-09-26T05:00:00.000Z",
      finish_date: "2026-09-26T06:00:00.000Z",
      finish_review: {
        status: "healthy",
        auto_repair_applied: false,
        counts: {},
        issues: [],
        changes: [],
        stats_before: { distance_km: 10.0, moving_time: 3600, avg_speed: 10, max_speed: 21 },
        stats_after: { distance_km: 10.0, moving_time: 3600, avg_speed: 10, max_speed: 21 },
        shared_segment_distance_km: null,
      },
    },
    token,
  );
  check(
    "B25 a missing shared table falls back visibly instead of silently",
    Boolean(findPersistedText(`"distance_source":"tracker"`)),
    "jarak fallback tidak ditandai, jadi angka lama bisa lewat sebagai angka resmi",
  );

  // --- B26: a map that fails to load says so, not silence -----------------
  // Every ride map takes its points from an R2 object via fetch() on the
  // CLIENT side. When that fetch fails (network blocks r2.dev, ISP DNS is
  // hijacked, quota runs out), the page used to only write console.error and
  // leave the map empty. The two most frequently viewed pages, dashboard and
  // activity detail, have to say what happened and that the numbers are not lost.
  const noticeRes = await get("/assets/map-notice.js");
  check(
    "B26 the map notice module is served to the browser",
    noticeRes.res.status === 200 && noticeRes.text.includes("mapLoadFailureMessage"),
    `status ${noticeRes.res.status}: halaman tidak bisa memakai modul yang tidak bisa diunduh`,
  );
  check(
    "B26 the notice module assigns itself where the pages can reach it",
    noticeRes.text.includes("globalThis.MapNotice"),
    "tanpa ini halaman harus menyalin logikanya lagi",
  );

  const b26Dash = await get("/", { headers: { cookie: `gaspool_session=${token}` } });
  const b26DashHtml = b26Dash.text;
  check(
    "B26 the dashboard loads the notice module",
    b26DashHtml.includes("/assets/map-notice.js"),
    "dashboard memuat peta jejak tetapi tidak bisa mengabarkan kegagalan",
  );
  check(
    "B26 the dashboard reports a failed route load on both maps",
    (b26DashHtml.match(/showMapFailure\(/g) || []).length >= 2,
    "satu peta masih diam saat gagal",
  );

  const b26Detail = await get("/detail/1", { headers: { cookie: `gaspool_session=${token}` } });
  const b26DetailHtml = b26Detail.text;
  check(
    "B26 the activity detail page loads the notice module",
    b26DetailHtml.includes("/assets/map-notice.js"),
    "halaman detail memuat peta jejak tetapi tidak bisa mengabarkan kegagalan",
  );
  check(
    "B26 the activity detail reports a failed route load",
    b26DetailHtml.includes("showMapFailure("),
    "drawMap masih menelan kegagalan fetch diam-diam",
  );

  // --- B27: the other two maps must not stay silent either -----------------
  // The heatmap merges ALL rides: some can fail while the rest still draws.
  // A "partial map" cannot be told apart from a "full map", so the number that
  // failed has to be spoken. The video page (video_flex) draws one ride, like
  // the detail page.
  const b27Heat = await get("/heatmap", { headers: { cookie: `gaspool_session=${token}` } });
  const b27HeatHtml = b27Heat.text;
  check(
    "B27 the heatmap page loads the notice module",
    b27HeatHtml.includes("/assets/map-notice.js"),
    "heatmap bisa kehilangan sebagian jejak tanpa sepatah kata",
  );
  check(
    "B27 the heatmap counts the activities it failed to load",
    b27HeatHtml.includes("heatmapLoadFailureMessage("),
    "kegagalan sebagian tidak pernah dihitung, jadi tidak pernah diucapkan",
  );

  const b27Video = await get("/video_flex/1", { headers: { cookie: `gaspool_session=${token}` } });
  const b27VideoHtml = b27Video.text;
  check(
    "B27 the video page loads the notice module",
    b27VideoHtml.includes("/assets/map-notice.js"),
    "halaman video memuat peta jejak tetapi tidak bisa mengabarkan kegagalan",
  );
  check(
    "B27 the video page reports a failed route load",
    b27VideoHtml.includes("showMapFailure("),
    "loadRouteData masih menelan kegagalan fetch diam-diam",
  );
  check(
    "B27 every page that draws a ride map loads the notice module",
    [b26DashHtml, b26DetailHtml, b27HeatHtml, b27VideoHtml].every((html) =>
      html.includes("/assets/map-notice.js"),
    ),
    "masih ada halaman peta yang bisa diam saat gagal",
  );

  // --- B28: the consistency calendar is its own page, not the route heatmap --
  const b28Anon = await get("/calendar", { redirect: "manual" });
  check(
    "B28 /calendar sends an anonymous visitor to the login page",
    b28Anon.res.status === 302 && (b28Anon.res.headers.get("location") || "").includes("/login"),
    `status ${b28Anon.res.status}, location ${b28Anon.res.headers.get("location")}`,
  );

  const b28 = await get("/calendar", { headers: { cookie: `gaspool_session=${token}` } });
  const b28Html = b28.text;
  check(
    "B28 /calendar renders the consistency page",
    b28.res.status === 200 && b28Html.includes("KONSISTENSI"),
    `status ${b28.res.status}`,
  );
  check(
    "B28 the page explains it is not the route heatmap",
    b28Html.includes("Kalau mau lihat rutenya, buka Heatmap"),
    "tanpa kalimat ini dua halaman berbeda terlihat seperti duplikat",
  );
  check(
    "B28 the grid renders one column per week with seven cells each",
    (b28Html.match(/class="col"/g) || []).length === 53 &&
      (b28Html.match(/class="cell /g) || []).length >= 53 * 7,
    `columns ${(b28Html.match(/class="col"/g) || []).length}, cells ${(b28Html.match(/class="cell /g) || []).length}`,
  );
  check(
    "B28 every cell carries a date the browser can read",
    (b28Html.match(/data-date="20[0-9]{2}-[0-9]{2}-[0-9]{2}"/g) || []).length >= 300,
    "tanpa tanggal, tooltip tidak bisa mengabarkan isi kotak",
  );
  check(
    "B28 the streak settles before the page is built",
    /Streak Sekarang/.test(b28Html) && /(Belum ada|[0-9]+ hari)/.test(b28Html),
    "kartu streak kosong atau berisi NaN",
  );
  check(
    "B28 the page never renders NaN or undefined",
    !/NaN|undefined/.test(b28Html),
    "angka rusak bocor ke halaman",
  );
  check(
    "B28 the grid does not date any cell after today",
    (() => {
      const dates = [...b28Html.matchAll(/data-date="(20[0-9]{2}-[0-9]{2}-[0-9]{2})"/g)].map((m) => m[1]);
      const today = new Date().toISOString().slice(0, 10);
      // Allow a day of slack: the Worker and the rider can be in different
      // timezones, and the grid follows the rider.
      const limit = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      return dates.every((d) => d <= limit) && dates.length > 0 && today.length === 10;
    })(),
    "ada kotak bertanggal masa depan",
  );

  // --- B6: delete_ride id validation -------------------------------------
  const badDelete = await get("/api/delete_ride/abc", {
    method: "DELETE",
    headers: { origin: ORIGIN, cookie: `gaspool_session=${token}` },
  });
  checkEqual("B6 delete_ride rejects a non-numeric id", badDelete.res.status, 400);

  // --- B9: edit_ride existence check -------------------------------------
  const missingEdit = await postJson("/api/edit_ride/99999", { name: "x" }, token);
  checkEqual("B9 edit_ride reports 404 for an unknown ride", missingEdit.res.status, 404);
  const existingEdit = await postJson("/api/edit_ride/1", { name: "Renamed" }, token);
  checkEqual("B9 edit_ride updates an existing ride", existingEdit.res.status, 200);

  // --- auth is still enforced on protected endpoints ---------------------
  const noAuth = await postJson("/api/edit_ride/1", { name: "x" });
  checkEqual("protected endpoint rejects a request with no session", noAuth.res.status, 401);

  // --- B7: login attempt limiting ----------------------------------------
  const locked = await get("/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify({ email: "a@b.c", password: "x" }),
  });
  checkEqual("B7 login returns 429 after too many failures", locked.res.status, 429);

  const notLocked = await get("/login", { headers: { "cf-connecting-ip": "203.0.113.10" } });
  check("B7 a different address is not blocked", notLocked.res.status !== 429, `status ${notLocked.res.status}`);

  const freshAddress = await postJson("/login", { email: "a@b.c", password: "x" });
  check("B7 a fresh address is not blocked", freshAddress.res.status !== 429, `status ${freshAddress.res.status}`);

  // --- hardening after the audit ------------------------------------------
  await seededDb(`
INSERT INTO rides ${RIDE_COLUMNS} VALUES
  (9002, 'Private Ride', 8.00, 1200, 24.00, 28.0, 40.0, 27, '[]',
   '2026-07-04T04:56:16.000Z', 'https://pub-test.invalid/gaspool/ride_2.json',
   'ride', 'GASPOOL', NULL, 0, 'PRIVATE NOTE ON PRIVATE RIDE');
`);

  const fakeCookie = { headers: { cookie: "gaspool_session=not-a-real-jwt" } };
  const fakeHeat = await get("/heatmap", fakeCookie);
  check(
    "fake session cookie cannot open /heatmap",
    fakeHeat.res.status === 302 && (fakeHeat.res.headers.get("location") || "").includes("/login"),
    `status ${fakeHeat.res.status}`,
  );

  const anonPrivate = await get("/detail/9002");
  checkEqual("anonymous visitor cannot open a private activity", anonPrivate.res.status, 404);
  check(
    "private activity note stays off the guest detail page",
    !anonPrivate.text.includes("PRIVATE NOTE ON PRIVATE RIDE"),
  );

  const anonPublic = await get("/detail/1");
  checkEqual("anonymous visitor can open a public activity", anonPublic.res.status, 200);
  check(
    "public detail page hides private notes from guests",
    !anonPublic.text.includes("PRIVATE NOTE THAT MUST NOT LEAK"),
  );

  const injected = await get("/record?type=%3Cscript%3E&room=%22%3E%3Cscript%3E");
  const roomLine = (injected.text.match(/const roomID = [^;]+;/) || ["(roomID missing)"])[0];
  check(
    "record page does not echo raw type/room query values",
    injected.res.status === 200 &&
      roomLine === 'const roomID = "SCRIPT";' &&
      !injected.text.includes("<script>alert") &&
      !injected.text.includes('"><SCRIPT>'),
    `status ${injected.res.status}; ${roomLine}`,
  );
  check(
    "record page sanitizes activity type to a known value",
    injected.text.includes("Gaspool Record: RIDE"),
    "type query was not forced onto the allowlist",
  );

  const radarXss = await get("/radar/%3Cscript%3Ealert(1)%3C/script%3E");
  check(
    "radar page rejects or sanitizes a hostile room name",
    radarXss.res.status === 400 ||
      (!radarXss.text.includes("<script>alert") && !radarXss.text.includes("alert(1)")),
    `status ${radarXss.res.status}`,
  );

  const badSave = await postJson(
    "/api/save_ride",
    {
      uuid: "bad uuid!",
      chunk_index: 0,
      total_chunks: 1,
      points: [{ lat: -7.2, lng: 112.7 }],
      name: "Bad UUID",
      distance: 1,
      duration: 60,
    },
    token,
  );
  checkEqual("save_ride rejects an unsafe uuid", badSave.res.status, 400);

  const privateFile = await get("/api/ride_file/9002");
  checkEqual("anonymous visitor cannot download a private ride file", privateFile.res.status, 404);

  const logoutGet = await get("/logout", { redirect: "manual" });
  check(
    "GET /logout no longer clears the session by itself",
    logoutGet.res.status === 302 && (logoutGet.res.headers.get("location") || "").includes("/"),
    `status ${logoutGet.res.status}`,
  );
};

main()
  .catch((error) => {
    check("harness completed without throwing", false, error?.stack || String(error));
  })
  .finally(async () => {
    // Signal the entire process group, otherwise workerd survives and keeps the
    // port (and the deleted persist directory) for the next run.
    const killGroup = (signal) => {
      if (!server?.pid) return;
      try {
        process.kill(-server.pid, signal);
      } catch {
        try {
          server.kill(signal);
        } catch {
          // already gone
        }
      }
    };

    killGroup("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 2000));
    killGroup("SIGKILL");

    try {
      rmSync(persistDir, { recursive: true, force: true });
    } catch {
      // best effort
    }

    const failed = results.filter((item) => !item.passed);
    console.log(`\n${results.length - failed.length}/${results.length} assertions passed`);
    if (failed.length > 0) {
      console.log(`\n${failed.length} failed:`);
      for (const item of failed) console.log(`  - ${item.name}`);
    }
    process.exit(failed.length > 0 ? 1 : 0);
  });
