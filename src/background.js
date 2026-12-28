/* PlexList service worker.
 *
 * Owns every Plex request and the Plex token. The content script never sees the
 * token and never talks to a Plex server directly — it only reads the page and
 * renders the dialog.
 *
 * Extensions are not subject to page CORS, but they ARE subject to host
 * permissions. Those are narrow on purpose: plex.tv and *.plex.direct only. Plex
 * advertises a *.plex.direct hostname even for a server that is only on the
 * local network, so no wildcard host access is needed — verified against a
 * server with Remote Access switched off.
 */

import * as plex from "./plex.js";

/* Per-port session. MV3 kills the worker aggressively, so anything that must
 * survive that (token, client id, library index) lives in chrome.storage.local;
 * this map is only a warm cache for the life of one open dialog. */
const sessions = new Map();

function sessionFor(port) {
  let s = sessions.get(port);
  if (!s) {
    s = { servers: null, conns: new Map(), index: null, indexMachine: null };
    sessions.set(port, s);
  }
  return s;
}

/* -------------------------------------------------------------- sign-in flow */

/* Opens a tab for the user to approve the PIN, then polls until Plex hands back
 * a token. The tab is watched so closing it fails fast instead of polling into
 * a five-minute timeout. */
async function signIn(progress) {
  const pin = await plex.createPin();
  const url = await plex.authUrl(pin.code);
  const tab = await chrome.tabs.create({ url, active: true });

  let closed = false;
  const onRemoved = (id) => {
    if (id === tab.id) closed = true;
  };
  chrome.tabs.onRemoved.addListener(onRemoved);

  progress("Waiting for you to approve access in the Plex tab…");
  try {
    const token = await plex.pollPin(pin.id, {
      isCancelled: async () => closed,
    });
    await plex.setToken(token);
    /* A different account means a different library; never reuse the old index. */
    await plex.dropCachedIndex();
    if (!closed) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch {
        /* Already gone. Nothing to report — the sign-in itself succeeded. */
      }
    }
    return { ok: true };
  } finally {
    chrome.tabs.onRemoved.removeListener(onRemoved);
  }
}

/* ------------------------------------------------------------ server + index */

async function getServers(session) {
  if (!session.servers) session.servers = await plex.listServers();
  /* accessToken stays in the worker. */
  return session.servers.map((s) => ({ id: s.id, name: s.name, owned: s.owned }));
}

async function getConn(session, serverId) {
  if (session.conns.has(serverId)) return session.conns.get(serverId);
  if (!session.servers) await plex.listServers().then((s) => (session.servers = s));
  const server = session.servers[serverId];
  if (!server) throw new Error("that server is no longer in your account list");
  const conn = await plex.connect(server);
  session.conns.set(serverId, conn);
  return conn;
}

/* Returns an index holding at least what these items need, reading only the parts
 * that are not already cached.
 *
 * Works on a local `index` throughout: switching servers starts a second lookup on
 * the same session, and going through session.index after an await could pick up
 * the other server's. */
async function getIndex(session, conn, items, progress, { everyEpisode = false } = {}) {
  let index = session.indexMachine === conn.machine ? session.index : null;
  if (!index) index = await plex.loadCachedIndex(conn.machine);
  if (!index) {
    progress("Reading your library…");
    index = await plex.buildIndex(conn);
  }

  const size = () => Object.keys(index.titles).length;
  const before = size();

  const episodes = items.filter((i) => i.kind === "tvEpisode");
  if (episodes.length < items.length) await plex.addMovies(conn, index, progress);
  await plex.addShows(conn, index, progress);
  if (everyEpisode || episodes.some((i) => !i.seriesId)) {
    await plex.addAllEpisodes(conn, index, progress);
  } else if (episodes.length) {
    await plex.addEpisodesOf(conn, index, episodes, progress);
  }

  session.index = index;
  session.indexMachine = conn.machine;
  if (size() !== before) {
    try {
      await plex.saveCachedIndex(conn.machine, index);
    } catch (e) {
      /* Chrome caps this storage at 10MB, which every episode on a big server
       * exceeds. The lookup is still good, so carry on; the only cost is reading
       * the library again next time. */
      console.error(`PlexList: could not cache the library index: ${e.message}`);
    }
  }
  return index;
}

/* ------------------------------------------------------------------ commands */

const commands = {
  async state() {
    return { signedIn: !!(await plex.getToken()) };
  },

  async signin(_msg, _session, progress) {
    return signIn(progress);
  },

  async signout(_msg, session) {
    await plex.clearToken();
    session.servers = null;
    session.conns.clear();
    session.index = null;
    session.indexMachine = null;
    return { ok: true };
  },

  async servers(_msg, session) {
    return getServers(session);
  },

  async coverage(msg, session, progress) {
    const conn = await getConn(session, msg.serverId);
    const items = msg.items || [];

    let index = await getIndex(session, conn, items, progress);
    let result = plex.matchItems(items, index);

    /* A miss of unknown type may be an episode. Pay for the full pull once, then
     * re-match. */
    if (!index.episodesLoaded && result.missing.some((i) => !i.kind)) {
      index = await getIndex(session, conn, items, progress, { everyEpisode: true });
      result = plex.matchItems(items, index);
    }

    return {
      matched: result.matched.map((m) => ({
        ratingKey: m.ratingKey,
        how: m.how,
        title: m.item.title,
      })),
      missing: result.missing,
      ambiguous: result.ambiguous,
      guessedByTitle: result.matched.filter((m) => m.how === "title").length,
      libraryMachine: conn.machine,
    };
  },

  async create(msg, session, progress) {
    const conn = await getConn(session, msg.serverId);
    const keys = (msg.ratingKeys || []).map(String);
    if (!keys.length) throw new Error("nothing to add");

    const ratingKey = await plex.createPlaylist(conn, msg.title, keys, progress);

    /* Read it back rather than trusting the write. One extra request, and it is
     * the difference between "created" and "probably created". */
    progress("Verifying the playlist…");
    const got = await plex.readPlaylist(conn, ratingKey);
    return {
      ratingKey,
      count: got.length,
      orderMatches: got.length === keys.length && got.every((k, i) => k === keys[i]),
    };
  },
};

/* -------------------------------------------------------------------- wiring */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "plexlist") return;
  const session = sessionFor(port);

  port.onMessage.addListener(async (msg) => {
    const fn = commands[msg.cmd];
    if (!fn) {
      port.postMessage({ id: msg.id, error: `unknown command: ${msg.cmd}` });
      return;
    }
    const progress = (text) => {
      try {
        port.postMessage({ evt: "progress", text });
      } catch {
        /* Port closed mid-operation; the operation itself still resolves or
         * throws below, so nothing is being swallowed here. */
      }
    };
    try {
      const result = await fn(msg, session, progress);
      port.postMessage({ id: msg.id, result });
    } catch (e) {
      port.postMessage({ id: msg.id, error: e?.message || String(e) });
    }
  });

  port.onDisconnect.addListener(() => sessions.delete(port));
});

/* Clicking the toolbar icon opens the panel on a supported page. If the content
 * script is not there, say why rather than doing nothing. */
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { cmd: "open-panel" });
  } catch {
    await chrome.action.setTitle({
      tabId: tab.id,
      title: "PlexList works on IMDb list/chart pages and Letterboxd lists.",
    });
  }
});
