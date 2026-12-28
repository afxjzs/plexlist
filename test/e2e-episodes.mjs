/* End-to-end: an IMDb list of TV episodes becomes a playlist on a server whose
 * TV library is too big to read in one request.
 *
 *   npm run e2e
 *   -> dist/e2e/<scenario>.png and dist/e2e/result.json
 *
 * Runs the real extension in a real Chromium: content scripts, service worker,
 * Plex sign-in, playlist creation. Only the outside world is faked, by one local
 * HTTPS server that every hostname is mapped to, so nothing leaves the machine.
 *
 * The fake Plex takes time in proportion to the items it returns, as a real one
 * does. Asked for every episode at once it needs 45 seconds, and Chrome kills an
 * extension worker whose fetch has not been answered after 30. That was the bug:
 * "Could not read that library: the extension worker disconnected".
 *
 * Chrome does NOT kill a worker that has a debugger attached, and Playwright
 * attaches to every worker it sees. So this talks CDP directly and attaches to
 * the page only. Do not "simplify" it to Playwright: the bug would stop
 * reproducing and the test would pass for the wrong reason.
 *
 * Playwright is used only to locate a Chromium (from gstack, like the other
 * browser checks here). Set PLEXLIST_CHROMIUM to use another; it must be Chromium
 * or Chrome for Testing, because branded Chrome ignores --load-extension.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(ROOT, "dist", "e2e");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chromiumPath() {
  let p = process.env.PLEXLIST_CHROMIUM;
  if (!p) {
    const req = createRequire(path.join(os.homedir(), ".claude/skills/gstack/package.json"));
    p = req("playwright").chromium.executablePath();
  }
  if (!fs.existsSync(p)) throw new Error(`no Chromium at ${p}; set PLEXLIST_CHROMIUM`);
  return p;
}

/* ------------------------------------------------------------ fake library */

const MS_PER_ITEM = 0.5;
const SHOWS = 400;
const EPS_PER_SHOW = 225; // 90,000 episodes: 45s in one response
const XFILES = 137; // which show is The X-Files

const movies = Array.from({ length: 2000 }, (_, i) => ({
  ratingKey: String(1000000 + i),
  type: "movie",
  title: `Movie ${i}`,
  year: 1990,
  Guid: [{ id: `imdb://tt1${String(i).padStart(6, "0")}` }],
}));
const shows = Array.from({ length: SHOWS }, (_, i) => ({
  ratingKey: String(2000000 + i),
  type: "show",
  title: i === XFILES ? "The X-Files" : `Show ${i}`,
  year: 1993,
  Guid: [{ id: i === XFILES ? "imdb://tt0106179" : `imdb://tt2${String(i).padStart(6, "0")}` }],
}));
const episode = (show, n) => {
  const id = show * EPS_PER_SHOW + n;
  return {
    ratingKey: String(3000000 + id),
    type: "episode",
    title: `Show ${show} Episode ${n}`,
    year: 1994,
    Guid: [{ id: `imdb://tt3${String(id).padStart(6, "0")}` }],
  };
};
const episodes = Array.from({ length: SHOWS * EPS_PER_SHOW }, (_, i) =>
  episode(Math.floor(i / EPS_PER_SHOW), i % EPS_PER_SHOW)
);
const withoutGuid = ({ Guid, ...rest }) => rest;

/* The list: four X-Files episodes out of library order, and one the server does
 * not have. */
const WANTED = [50, 3, 200, 7].map((n) => episode(XFILES, n));
const LISTED = [
  ...WANTED.map((e) => ({ id: e.Guid[0].id.slice("imdb://".length), title: e.title })),
  { id: "tt9999999", title: "Not On This Server" },
];

/* Same shape as the live page (read off imdb.com/list/ls033973384 2026-12-28). */
function imdbPage({ withSeries }) {
  const edges = LISTED.map((e, i) => ({
    node: { absolutePosition: i + 1 },
    listItem: {
      id: e.id,
      titleText: { text: e.title },
      titleType: { id: "tvEpisode" },
      releaseYear: { year: 1994 },
      series: withSeries
        ? { series: { id: "tt0106179", titleText: { text: "The X-Files" } } }
        : null,
    },
  }));
  const data = {
    props: {
      pageProps: {
        totalItems: edges.length,
        mainColumnData: {
          list: {
            name: { originalText: "Monsters of the Week" },
            titleListItemSearch: {
              total: edges.length,
              pageInfo: { hasNextPage: false },
              edges,
            },
          },
        },
      },
    },
  };
  return `<!doctype html><title>list</title><h1>list</h1>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`;
}

/* ------------------------------------------------------- fake outside world */

function startWorld(tls) {
  const log = [];
  const problems = [];
  let playlist = null;

  const server = https.createServer(tls, async (req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    const u = new URL(req.url, `https://${host}`);
    const q = u.searchParams;
    const json = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const html = (body) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    };

    if (host === "www.imdb.com") {
      if (u.pathname === "/list/ls1/") return html(imdbPage({ withSeries: true }));
      if (u.pathname === "/list/ls2/") return html(imdbPage({ withSeries: false }));
      res.writeHead(404);
      return res.end();
    }
    if (host === "app.plex.tv") return html("<!doctype html><title>approve</title>");
    if (host === "plex.tv") {
      if (u.pathname === "/api/v2/pins") return json({ id: 1, code: "abc" }, 201);
      if (u.pathname === "/api/v2/pins/1") return json({ authToken: "account-token" });
      if (u.pathname === "/api/v2/resources") {
        return json([
          {
            name: "Big Server",
            provides: "server",
            owned: false,
            accessToken: "server-token",
            connections: [{ uri: "https://big.plex.direct", local: false }],
          },
        ]);
      }
    }
    if (host !== "big.plex.direct") {
      /* Chromium's own background traffic lands here too. Refuse it. */
      res.writeHead(404);
      return res.end();
    }

    if (req.headers["x-plex-token"] !== "server-token") return json({}, 401);
    log.push(`${req.method} ${u.pathname}${u.search}`);

    const list = async (all) => {
      const start = Number(q.get("X-Plex-Container-Start") || 0);
      const size = q.has("X-Plex-Container-Size")
        ? Number(q.get("X-Plex-Container-Size"))
        : all.length;
      const page = all.slice(start, start + size);
      await sleep(page.length * MS_PER_ITEM);
      json({
        MediaContainer: {
          size: page.length,
          totalSize: all.length,
          offset: start,
          /* Verified on a real server: no includeGuids, no Guid array. */
          Metadata: q.get("includeGuids") === "1" ? page : page.map(withoutGuid),
        },
      });
    };

    if (u.pathname === "/") return json({ MediaContainer: { machineIdentifier: "m1" } });
    if (u.pathname === "/library/sections") {
      return json({
        MediaContainer: {
          Directory: [
            { key: "1", type: "movie", title: "Movies" },
            { key: "2", type: "show", title: "TV" },
          ],
        },
      });
    }
    if (u.pathname === "/library/sections/1/all") return list(movies);
    if (u.pathname === "/library/sections/2/all") {
      return list(q.get("type") === "4" ? episodes : shows);
    }
    let m = u.pathname.match(/^\/library\/metadata\/(\d+)\/allLeaves$/);
    if (m) {
      const show = Number(m[1]) - 2000000;
      /* Whether a real allLeaves honors includeGuids is NOT verified, so model
       * the worse case: it never returns ids. */
      q.delete("includeGuids");
      return list(episodes.slice(show * EPS_PER_SHOW, (show + 1) * EPS_PER_SHOW));
    }
    m = u.pathname.match(/^\/library\/metadata\/([\d,]+)$/);
    if (m) {
      /* Verified on a real server: batch metadata always carries Guid. */
      q.set("includeGuids", "1");
      return list(m[1].split(",").map((k) => episodes[Number(k) - 3000000]));
    }
    if (u.pathname === "/playlists" && req.method === "POST") {
      playlist = { title: q.get("title"), keys: q.get("uri").split("/").pop().split(",") };
      return json({ MediaContainer: { Metadata: [{ ratingKey: "77" }] } });
    }
    if (u.pathname === "/playlists/77/items" && req.method === "GET") {
      return json({
        MediaContainer: { Metadata: playlist.keys.map((ratingKey) => ({ ratingKey })) },
      });
    }
    problems.push(`fake Plex has no answer for ${req.method} ${req.url}`);
    json({}, 500);
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, log, problems, port: server.address().port, playlist: () => playlist })
    );
  });
}

/* ----------------------------------------------------------------- browser */

async function openPage(port, url, profile) {
  const chrome = spawn(
    chromiumPath(),
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      `--disable-extensions-except=${ROOT}`,
      `--load-extension=${ROOT}`,
      `--host-resolver-rules=MAP * 127.0.0.1:${port}, EXCLUDE 127.0.0.1`,
      "--ignore-certificate-errors",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1100,800",
      url,
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  chrome.stderr.on("data", (d) => (stderr += d));
  const died = () => chrome.exitCode !== null || chrome.signalCode !== null;

  async function until(what, fn, ms = 20000) {
    const stop = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (died()) throw new Error(`Chromium exited early:\n${stderr}`);
      if (Date.now() > stop) throw new Error(`gave up waiting for ${what}`);
      await sleep(100);
    }
  }

  const close = async () => {
    if (died()) return;
    const gone = new Promise((r) => chrome.once("exit", r));
    chrome.kill();
    await gone;
  };

  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    await until("DevTools", () => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").includes("\n"));
    const devtools = fs.readFileSync(portFile, "utf8").split("\n")[0];
    const target = await until("the list page", async () => {
      const all = await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json();
      return all.find((t) => t.type === "page" && t.url === url);
    });

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("could not attach to the page"));
    });
    let id = 0;
    const waiting = new Map();
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    };
    const cdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        waiting.set(++id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
        ws.send(JSON.stringify({ id, method, params }));
      });
    const js = async (expression) => {
      const r = await cdp("Runtime.evaluate", { expression, returnByValue: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      }
      return r.result.value;
    };
    return { js, cdp, until, close };
  } catch (e) {
    await close();
    throw e;
  }
}

/* --------------------------------------------------------------- scenarios */

const PANEL = `document.querySelector("#plexlist-root")?.shadowRoot`;
const button = (act) => `${PANEL}?.querySelector('[data-act="${act}"]')`;
const text = (sel) => `(${PANEL}?.querySelector('${sel}')?.textContent || "").replace(/\\s+/g, " ").trim()`;

async function run(name, listPath, tls, check) {
  const world = await startWorld(tls);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "plexlist-e2e-"));
  const seen = { name, ok: false };
  let page;
  try {
    page = await openPage(world.port, `https://www.imdb.com${listPath}`, profile);
    const { js, until } = page;

    await until("the Save to Plex button", () => js(`!!${PANEL}?.querySelector(".launch")`));
    await js(`${PANEL}.querySelector(".launch").click()`);
    await until("the sign-in button", () => js(`!!${button("signin")}`));
    await js(`${button("signin")}.click()`);

    const t0 = Date.now();
    await until(
      "a coverage result",
      () => js(`/ are on |Could not/.test(${text('[data-el="cover"]')} + ${text(".status")})`),
      180000
    );
    seen.lookupSeconds = (Date.now() - t0) / 1000;
    seen.coverage = await js(text('[data-el="cover"]'));
    seen.requests = [...world.log];

    if (!seen.coverage.startsWith("4 of the 5 titles read from this page are on Big Server")) {
      throw new Error(`expected 4 of 5 found, panel says: ${seen.coverage}`);
    }
    if (!seen.coverage.includes("Not On This Server")) {
      throw new Error(`panel does not name the skipped title: ${seen.coverage}`);
    }

    await js(`${button("create")}.click()`);
    await until("the playlist", () => js(`/^(Created|Failed)/.test(${text(".status")})`));
    seen.status = await js(text(".status"));
    seen.playlist = world.playlist();
    const want = WANTED.map((e) => e.ratingKey).join();
    if (seen.playlist?.keys.join() !== want) {
      throw new Error(`playlist should hold ${want}, got ${seen.playlist?.keys}`);
    }
    if (!seen.status.startsWith("Created “Monsters of the Week” with 4 items") || /Warning/.test(seen.status)) {
      throw new Error(`unexpected final status: ${seen.status}`);
    }
    check?.(world.log);
    if (world.problems.length) throw new Error(world.problems.join("; "));
    seen.ok = true;
  } catch (e) {
    seen.error = e.message;
  } finally {
    if (page) {
      const shot = await page.cdp("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(shot.data, "base64"));
      await page.close();
    }
    world.server.closeAllConnections();
    world.server.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(
    `${seen.ok ? "PASS" : "FAIL"} ${name}` +
      (seen.lookupSeconds ? ` (lookup ${seen.lookupSeconds.toFixed(1)}s)` : "") +
      (seen.error ? `\n     ${seen.error}` : "")
  );
  return seen;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "plexlist-cert-"));
const keyFile = path.join(certDir, "k.pem");
const certFile = path.join(certDir, "c.pem");
execFileSync(
  "openssl",
  ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", keyFile, "-out", certFile],
  { stdio: "pipe" }
);
const tls = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
fs.rmSync(certDir, { recursive: true });

/* Each scenario has its own server, profile and browser, so they run together. */
const results = await Promise.all([
  /* What IMDb sends today: every episode names its series. */
  run("series-known", "/list/ls1/", tls, (log) => {
    const wasteful = log.filter((l) => /sections\/1\/all|[?&]type=4/.test(l));
    if (wasteful.length) {
      throw new Error(`read libraries this list does not need: ${wasteful.join(", ")}`);
    }
  }),
  /* No series named, so every episode has to be read. Slow, but it must finish. */
  run("series-unknown", "/list/ls2/", tls),
]);
fs.writeFileSync(path.join(OUT, "result.json"), JSON.stringify(results, null, 2));
console.log(`artifacts: ${OUT}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
