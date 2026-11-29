'use strict';
/*
 * Radlers Dito – Server
 * Express liefert das Frontend aus, Socket.IO übernimmt die Echtzeit-Kommunikation.
 * Der Server ist die einzige Quelle der Wahrheit: Spielstand, Sperrregeln,
 * Abgleich und Punkteberechnung passieren ausschließlich hier.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

// ------------------------------------------------------------------
// Konfiguration
// ------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST_PIN = String(process.env.HOST_PIN || '').trim();
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 20;

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 15;
const MAX_WAITING = 10;
const MAX_NAME = 20;
const MAX_TERM = 40;
const MAX_CATEGORY = 80;
const MAX_CUSTOM_CARDS = 50;
const MAX_OPEN_REQUESTS = 9;

const GRIDS_PER_GAME = 3;
const CARDS_PER_GRID = 3;
const TERMS_PER_CARD = 3;
const ROW_POINTS = [3, 2, 1]; // oben, Mitte, unten
const COL_POINTS = [1, 2, 3]; // links, Mitte, rechts

const ROOM_IDLE_MS = 2 * 60 * 60 * 1000;    // 2 h ohne jede Aktion -> löschen
const ROOM_EMPTY_MS = 15 * 60 * 1000;       // 15 min niemand verbunden -> löschen
const ROOM_FINISHED_MS = 30 * 60 * 1000;    // 30 min nach Endwertung ohne neues Spiel -> löschen
const ADMIN_GRACE_MS = 45 * 1000;           // so lange darf der Admin offline sein
const DRAWER_GRACE_MS = 20 * 1000;          // so lange wartet man auf eine:n Kartenzieher:in offline

const PIN_MAX_FAILS = 6;
const PIN_BLOCK_MS = 10 * 60 * 1000;

// ------------------------------------------------------------------
// Hilfsfunktionen
// ------------------------------------------------------------------
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]', 'g');

/** Text säubern: Steuerzeichen raus, Leerraum zusammenfassen, trimmen, kürzen. */
function cleanText(value, max) {
  let s = String(value == null ? '' : value).normalize('NFC').replace(CONTROL_CHARS, '');
  s = s.replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  if (chars.length > max) s = chars.slice(0, max).join('').trim();
  return s;
}

/** Vergleichsform: gleiches Wort, Groß-/Kleinschreibung egal, Leerzeichen am Rand egal. */
function normTerm(s) {
  return cleanText(s, 200).toLocaleLowerCase('de-DE');
}

function newId(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function pinMatches(input) {
  if (!HOST_PIN) return false;
  const a = crypto.createHash('sha256').update(String(input || '').trim()).digest();
  const b = crypto.createHash('sha256').update(HOST_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

// ------------------------------------------------------------------
// Karten
// ------------------------------------------------------------------
function loadStandardCards() {
  const file = path.join(__dirname, 'public', 'karten.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.karten) ? raw.karten : []);
    const cards = [];
    const seen = new Set();
    list.forEach((c, i) => {
      if (!c || !Array.isArray(c.kategorien) || c.kategorien.length !== 2) return;
      const a = cleanText(c.kategorien[0], MAX_CATEGORY);
      const b = cleanText(c.kategorien[1], MAX_CATEGORY);
      if (!a || !b) return;
      let id = cleanText(c.id || `karte-${i + 1}`, 40);
      if (seen.has(id)) id = `${id}-${i + 1}`;
      seen.add(id);
      cards.push({ id, kategorien: [a, b], quelle: c.quelle === 'eigen' ? 'eigen' : 'standard' });
    });
    return cards;
  } catch (err) {
    console.error('karten.json konnte nicht gelesen werden:', err.message);
    return [];
  }
}

const FILE_CARDS = loadStandardCards();
console.log(`${FILE_CARDS.length} Karten aus karten.json geladen.`);

// ------------------------------------------------------------------
// Räume & Spieler
// ------------------------------------------------------------------
/** @type {Map<string, any>} */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // ohne I und O (Verwechslung mit 1/0)

function newRoomCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function createRoom() {
  const now = Date.now();
  const room = {
    code: newRoomCode(),
    created: now,
    lastActive: now,
    emptySince: null,
    finalSince: null,
    phase: 'lobby', // lobby | choosing | writing | review | roundResult | final
    players: [],
    adminId: null,
    customCards: [],
    gameNo: 0,
    game: null,
  };
  rooms.set(room.code, room);
  return room;
}

function newPlayer(name, key, status) {
  return {
    id: newId(),
    key,
    name,
    status, // active | waiting
    connected: false,
    socketId: null,
    disconnectedAt: null,
    grids: null,
  };
}

const findPlayer = (room, id) => room.players.find((p) => p.id === id);
const activePlayers = (room) => room.players.filter((p) => p.status === 'active');
const nameTaken = (room, name, exceptId) =>
  room.players.some((p) => p.id !== exceptId && p.name.toLocaleLowerCase('de-DE') === name.toLocaleLowerCase('de-DE'));

function emptyGrid() {
  return Array.from({ length: 9 }, () => ({ v: '', k: null, p: null }));
}

function curGrid(room, p) {
  return p.grids ? p.grids[room.game.gridIndex] : null;
}

function countFor(grid, k) {
  return grid.filter((c) => c.v && c.k === k).length;
}

/** Ein Feld ist gesperrt, wenn es vor dem letzten Kartenwechsel ausgefüllt wurde (oder die Auswertung läuft). */
function isLocked(room, cell) {
  if (!cell.v) return false;
  if (room.phase !== 'writing' && room.phase !== 'choosing') return true;
  return cell.p < room.game.cardIndex;
}

/** Höchste Kartennummer, zu der man gerade Begriffe eintragen darf. */
function maxWritableCard(room) {
  if (room.phase === 'writing') return room.game.cardIndex;
  if (room.phase === 'choosing') return room.game.cardIndex - 1;
  return -1;
}

function deckFor(room) {
  return FILE_CARDS.concat(room.customCards);
}

// ------------------------------------------------------------------
// Spielablauf
// ------------------------------------------------------------------
function startGame(room) {
  const ready = room.players.filter((p) => p.status === 'active' && p.connected);
  // Aktive, aber gerade nicht verbundene Spieler kommen auf die Warteliste
  room.players.forEach((p) => {
    if (p.status === 'active' && !p.connected) p.status = 'waiting';
    p.grids = null;
  });
  ready.forEach((p) => {
    p.grids = Array.from({ length: GRIDS_PER_GAME }, emptyGrid);
  });
  room.gameNo += 1;
  room.finalSince = null;
  room.game = {
    gridIndex: 0,
    cardIndex: 0,
    used: new Set(),
    drawOrder: shuffle(ready.map((p) => p.id)),
    drawPtr: -1,
    drawerId: null,
    drawerSince: 0,
    drawnCard: null,
    cats: Array.from({ length: GRIDS_PER_GAME }, () => []),
    links: [],
    requests: [],
    results: [],
  };
  beginChoosing(room);
}

function beginChoosing(room) {
  room.phase = 'choosing';
  nextDrawer(room);
  drawCard(room);
}

function nextDrawer(room) {
  const g = room.game;
  const n = g.drawOrder.length;
  for (let i = 1; i <= n; i++) {
    const idx = (g.drawPtr + i) % n;
    const p = findPlayer(room, g.drawOrder[idx]);
    if (p && p.status === 'active' && p.connected) {
      g.drawPtr = idx;
      g.drawerId = p.id;
      g.drawerSince = Date.now();
      return;
    }
  }
  // Niemand verbunden: nächste noch vorhandene Person nehmen
  for (let i = 1; i <= n; i++) {
    const idx = (g.drawPtr + i) % n;
    const p = findPlayer(room, g.drawOrder[idx]);
    if (p && p.status === 'active') {
      g.drawPtr = idx;
      g.drawerId = p.id;
      g.drawerSince = Date.now();
      return;
    }
  }
  g.drawerId = null;
}

function drawCard(room) {
  const g = room.game;
  let pool = deckFor(room).filter((c) => !g.used.has(c.id));
  if (!pool.length) {
    // Sicherheitsnetz – mit 10+ Karten passiert das bei 9 Karten pro Spiel nie
    g.used.clear();
    pool = deckFor(room);
  }
  if (!pool.length) {
    pool = [{ id: 'notfall', kategorien: ['Etwas Rundes', 'Etwas Grünes'], quelle: 'standard' }];
  }
  const card = pool[crypto.randomInt(pool.length)];
  g.used.add(card.id);
  g.drawnCard = card;
}

function chooseCategory(room, p, idx) {
  const g = room.game;
  const card = g.drawnCard;
  const drawer = findPlayer(room, g.drawerId);
  g.cats[g.gridIndex][g.cardIndex] = {
    text: card.kategorien[idx],
    by: drawer ? drawer.name : p.name,
    cardId: card.id,
    quelle: card.quelle,
  };
  g.drawnCard = null;
  room.phase = 'writing';
  maybeAutoAdvance(room);
}

/** Automatisch weiter, sobald alle aktiven Spieler fertig sind. */
function maybeAutoAdvance(room) {
  if (room.phase !== 'writing') return;
  const g = room.game;
  const act = activePlayers(room).filter((p) => p.grids);
  if (!act.length) return;
  if (g.cardIndex < CARDS_PER_GRID - 1) {
    if (act.every((p) => countFor(curGrid(room, p), g.cardIndex) >= TERMS_PER_CARD)) advance(room);
  } else if (act.every((p) => curGrid(room, p).every((c) => c.v))) {
    // Letzte Karte: erst auswerten, wenn wirklich alle 9 Felder voll sind (Nachtragen ermöglichen)
    advance(room);
  }
}

function advance(room) {
  const g = room.game;
  if (g.cardIndex < CARDS_PER_GRID - 1) {
    g.cardIndex += 1;
    beginChoosing(room);
  } else {
    room.phase = 'review';
    g.links = [];
    g.requests = [];
  }
}

// ------------------------------------------------------------------
// Auswertung
// ------------------------------------------------------------------
/**
 * Bildet die Gruppen gleichbedeutender Begriffe des aktuellen Rasters.
 * Automatisch: gleiche Kategorie + gleiches normalisiertes Wort.
 * Manuell: bestätigte Verknüpfungen (g.links).
 * Pro Gruppe zählt jeder Spieler nur einmal (weitere eigene Felder = "doppelt" = rot).
 */
function evaluate(room, final) {
  const g = room.game;
  const gi = g.gridIndex;
  const entries = new Map();
  for (const p of activePlayers(room)) {
    if (!p.grids) continue;
    p.grids[gi].forEach((c, i) => {
      if (!c.v || c.k === null) return;
      const id = `${p.id}:${i}`;
      entries.set(id, { id, pid: p.id, name: p.name, cell: i, k: c.k, text: c.v, norm: normTerm(c.v) });
    });
  }

  const parent = new Map();
  for (const id of entries.keys()) parent.set(id, id);
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const byKey = new Map();
  for (const e of entries.values()) {
    const key = `${e.k}|${e.norm}`;
    if (byKey.has(key)) union(byKey.get(key), e.id);
    else byKey.set(key, e.id);
  }
  for (const l of g.links) {
    if (entries.has(l.a) && entries.has(l.b)) union(l.a, l.b);
  }

  const groups = new Map();
  for (const e of entries.values()) {
    const r = find(e.id);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(e);
  }
  for (const [gid, list] of groups) {
    list.sort((a, b) => a.cell - b.cell);
    const primary = new Map();
    for (const e of list) if (!primary.has(e.pid)) primary.set(e.pid, e.id);
    const n = primary.size;
    for (const e of list) {
      e.gid = gid;
      e.n = n;
      e.dup = primary.get(e.pid) !== e.id;
      if (e.dup) e.color = 'red';
      else if (n >= 3) e.color = 'green';
      else if (n === 2) e.color = 'gold';
      else e.color = final ? 'red' : 'white';
    }
  }
  return { entries, groups };
}

function pointsFor(color) {
  if (color === 'gold') return 2;
  if (color === 'green') return 1;
  return 0;
}

function lineBonus(colors) {
  const good = (i) => colors[i] === 'gold' || colors[i] === 'green';
  const lines = [];
  for (let r = 0; r < 3; r++) {
    if (good(r * 3) && good(r * 3 + 1) && good(r * 3 + 2)) lines.push({ t: 'r', i: r, pts: ROW_POINTS[r] });
  }
  for (let c = 0; c < 3; c++) {
    if (good(c) && good(c + 3) && good(c + 6)) lines.push({ t: 'c', i: c, pts: COL_POINTS[c] });
  }
  return lines;
}

function finishReview(room) {
  const g = room.game;
  const gi = g.gridIndex;
  const ev = evaluate(room, true);
  const players = activePlayers(room)
    .filter((p) => p.grids)
    .map((p) => {
      const cells = p.grids[gi].map((c, i) => {
        const e = ev.entries.get(`${p.id}:${i}`);
        const color = e ? e.color : 'red';
        return { v: c.v, k: c.k, color, pts: pointsFor(color), dup: !!(e && e.dup), late: !!(c.v && c.p > c.k) };
      });
      const field = cells.reduce((s, c) => s + c.pts, 0);
      const lines = lineBonus(cells.map((c) => c.color));
      const bonus = lines.reduce((s, l) => s + l.pts, 0);
      return { id: p.id, name: p.name, cells, field, lines, bonus, total: field + bonus };
    });
  // Gruppenübersicht für die Anzeige
  const cats = g.cats[gi].map((c, k) => ({ k, text: c.text, groups: groupsForView(ev, k, null) }));
  g.results[gi] = { grid: gi, cats, players };
  g.requests = [];
  room.phase = 'roundResult';
}

function groupsForView(ev, k, meId) {
  const order = { gold: 0, green: 1, white: 2, red: 3 };
  const out = [];
  for (const [gid, list] of ev.groups) {
    if (list[0].k !== k) continue;
    const main = list.find((e) => !e.dup) || list[0];
    out.push({
      gid,
      n: main.n,
      color: main.color,
      hasMe: meId ? list.some((e) => e.pid === meId) : false,
      entries: list.map((e) => ({ id: e.id, pid: e.pid, name: e.name, text: e.text, dup: e.dup, cell: e.cell })),
    });
  }
  out.sort((a, b) => order[a.color] - order[b.color] || b.n - a.n);
  return out;
}

function totalsFor(room) {
  const g = room.game;
  const map = new Map();
  g.results.forEach((r, gi) => {
    if (!r) return;
    r.players.forEach((x) => {
      if (!map.has(x.id)) map.set(x.id, { id: x.id, name: x.name, perGrid: [null, null, null], total: 0, gold: 0 });
      const t = map.get(x.id);
      t.name = x.name;
      t.perGrid[gi] = x.total;
      t.total += x.total;
      t.gold += x.cells.filter((c) => c.color === 'gold').length;
    });
  });
  // Nur Spieler, die noch im Raum sind, in die Rangliste
  const list = [...map.values()].filter((t) => findPlayer(room, t.id));
  list.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'de'));
  let lastTotal = null;
  let lastRank = 0;
  list.forEach((t, i) => {
    if (t.total !== lastTotal) {
      lastRank = i + 1;
      lastTotal = t.total;
    }
    t.rank = lastRank;
  });
  return list;
}

// ------------------------------------------------------------------
// Verknüpfungen (manuelle Phase)
// ------------------------------------------------------------------
function groupPids(ev, entryId) {
  const e = ev.entries.get(entryId);
  if (!e) return new Set();
  return new Set(ev.groups.get(e.gid).map((x) => x.pid));
}

function canMerge(ev, a, b) {
  const ea = ev.entries.get(a);
  const eb = ev.entries.get(b);
  if (!ea || !eb) return 'Begriff nicht mehr vorhanden.';
  if (ea.k !== eb.k) return 'Nur Begriffe derselben Kategorie können verknüpft werden.';
  if (ea.pid === eb.pid) return 'Eigene Begriffe kann man nicht miteinander verknüpfen.';
  if (ea.gid === eb.gid) return 'Die Begriffe gehören schon zusammen.';
  const pa = groupPids(ev, a);
  for (const pid of groupPids(ev, b)) {
    if (pa.has(pid)) return 'Das geht nicht: Dann hätte ein Spieler zwei Begriffe in derselben Gruppe.';
  }
  return null;
}

function cleanupAfterRemoval(room, pid) {
  const g = room.game;
  if (!g) return;
  const owner = (entryId) => entryId.split(':')[0];
  g.links = g.links.filter((l) => owner(l.a) !== pid && owner(l.b) !== pid);
  g.requests = g.requests.filter((r) => r.from !== pid && r.to !== pid);
}

// ------------------------------------------------------------------
// Sicht eines einzelnen Spielers (nur das, was er sehen darf!)
// ------------------------------------------------------------------
function viewFor(room, p, ev) {
  const g = room.game;
  const isAdmin = room.adminId === p.id;
  const v = {
    code: room.code,
    phase: room.phase,
    gameNo: room.gameNo,
    me: { id: p.id, name: p.name, status: p.status, isAdmin },
    players: room.players.map((x) => ({
      id: x.id,
      name: x.name,
      connected: x.connected,
      status: x.status,
      isAdmin: x.id === room.adminId,
      inGame: !!x.grids,
    })),
    limits: { min: MIN_PLAYERS, max: MAX_PLAYERS, term: MAX_TERM, name: MAX_NAME, category: MAX_CATEGORY, customCards: MAX_CUSTOM_CARDS },
    deck: { file: FILE_CARDS.length, custom: room.customCards.length },
    customCards: room.customCards.map((c) => ({ id: c.id, kategorien: c.kategorien, by: c.by })),
  };
  if (!g || room.phase === 'lobby') return v;

  const gi = g.gridIndex;
  const drawer = findPlayer(room, g.drawerId);
  v.game = {
    grid: gi,
    card: g.cardIndex,
    gridsTotal: GRIDS_PER_GAME,
    cats: g.cats[gi].map((c, k) => ({ k, text: c.text, by: c.by })),
    drawerId: g.drawerId,
    drawerName: drawer ? drawer.name : '',
    drawerOnline: !!(drawer && drawer.connected),
    maxK: maxWritableCard(room),
  };
  if (room.phase === 'choosing' && g.drawnCard && (p.id === g.drawerId || isAdmin)) {
    v.game.options = g.drawnCard.kategorien.slice();
  }
  v.game.progress = activePlayers(room)
    .filter((x) => x.grids)
    .map((x) => {
      const grid = x.grids[gi];
      return {
        id: x.id,
        name: x.name,
        connected: x.connected,
        counts: [0, 1, 2].map((k) => countFor(grid, k)),
        filled: grid.filter((c) => c.v).length,
      };
    });
  v.history = g.results.map((r) => r && { grid: r.grid, players: r.players.map((x) => ({ id: x.id, name: x.name, field: x.field, bonus: x.bonus, total: x.total })) });
  v.totals = totalsFor(room);

  if (p.status === 'active' && p.grids) {
    const grid = p.grids[gi];
    if (room.phase === 'choosing' || room.phase === 'writing') {
      v.mine = grid.map((c) => ({ v: c.v, k: c.k, locked: isLocked(room, c), late: !!(c.v && c.p > c.k) }));
    } else if (room.phase === 'review') {
      v.mine = grid.map((c, i) => {
        const e = ev.entries.get(`${p.id}:${i}`);
        return { v: c.v, k: c.k, locked: true, late: !!(c.v && c.p > c.k), color: e ? e.color : (c.v ? 'white' : 'empty'), dup: !!(e && e.dup) };
      });
    }
  }

  if (room.phase === 'review') {
    const entryInfo = (id) => {
      const e = ev.entries.get(id);
      return e ? { id, pid: e.pid, name: e.name, text: e.text, k: e.k } : null;
    };
    v.review = {
      cats: g.cats[gi].map((c, k) => ({ k, text: c.text, groups: groupsForView(ev, k, p.id) })),
      links: g.links.map((l) => {
        const a = entryInfo(l.a);
        const b = entryInfo(l.b);
        if (!a || !b) return null;
        return { id: l.id, a, b, k: a.k, canUndo: isAdmin || a.pid === p.id || b.pid === p.id };
      }).filter(Boolean),
      reqIn: g.requests.filter((r) => r.to === p.id).map((r) => ({ id: r.id, from: entryInfo(r.a), to: entryInfo(r.b) })).filter((r) => r.from && r.to),
      reqOut: g.requests.filter((r) => r.from === p.id).map((r) => ({ id: r.id, from: entryInfo(r.a), to: entryInfo(r.b) })).filter((r) => r.from && r.to),
    };
  }

  if (room.phase === 'roundResult' || room.phase === 'final') {
    v.result = g.results[gi] || null;
  }
  if (room.phase === 'final') {
    v.ranking = v.totals;
  }
  return v;
}

// ------------------------------------------------------------------
// Server
// ------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true, rooms: rooms.size }));

app.get('/qr/:code.svg', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (code.length !== 4) return res.status(400).end();
  const host = String(req.get('host') || '').replace(/[^a-zA-Z0-9.:-]/g, '');
  const url = `${req.protocol}://${host}/?raum=${code}`;
  try {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#12315a', light: '#ffffff' } });
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
  } catch (err) {
    res.status(500).end();
  }
});

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html') || filePath.endsWith('.json')) res.set('Cache-Control', 'no-cache');
  },
}));

const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000,
  pingTimeout: 25000,
  maxHttpBufferSize: 20000,
});

/** Jedem verbundenen Spieler seine persönliche Sicht schicken. */
function sync(room) {
  room.lastActive = Date.now();
  const ev = room.phase === 'review' ? evaluate(room, false) : null;
  for (const p of room.players) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', viewFor(room, p, ev));
  }
}

function deleteRoom(room, reason) {
  for (const p of room.players) {
    if (p.socketId) {
      io.to(p.socketId).emit('roomClosed', { reason });
      const s = io.sockets.sockets.get(p.socketId);
      if (s) s.data = {};
    }
  }
  rooms.delete(room.code);
}

function pickNewAdmin(room) {
  const cands = room.players.filter((p) => p.connected && p.id !== room.adminId);
  const pref = cands.filter((p) => p.status === 'active');
  const pool = pref.length ? pref : cands;
  if (!pool.length) return false;
  room.adminId = pool[crypto.randomInt(pool.length)].id;
  return true;
}

function removePlayer(room, pid) {
  const idx = room.players.findIndex((p) => p.id === pid);
  if (idx < 0) return;
  const [p] = room.players.splice(idx, 1);
  if (p.socketId) {
    const s = io.sockets.sockets.get(p.socketId);
    if (s) s.data = {};
  }
  if (!room.players.length) {
    rooms.delete(room.code);
    return;
  }
  if (room.adminId === pid) {
    if (!pickNewAdmin(room)) room.adminId = room.players[crypto.randomInt(room.players.length)].id;
  }
  if (room.game) {
    cleanupAfterRemoval(room, pid);
    if (room.phase === 'choosing' && room.game.drawerId === pid) nextDrawer(room);
    maybeAutoAdvance(room);
  }
  sync(room);
}

function attach(socket, room, p) {
  if (p.socketId && p.socketId !== socket.id) {
    const old = io.sockets.sockets.get(p.socketId);
    if (old) {
      old.data = {};
      old.emit('replaced');
    }
  }
  // Falls dieser Socket vorher in einem anderen Raum war
  detach(socket);
  p.socketId = socket.id;
  p.connected = true;
  p.disconnectedAt = null;
  room.emptySince = null;
  socket.data = { code: room.code, pid: p.id };
}

function detach(socket) {
  const { code, pid } = socket.data || {};
  if (!code) return;
  const room = rooms.get(code);
  socket.data = {};
  if (!room) return;
  const p = findPlayer(room, pid);
  if (p && p.socketId === socket.id) {
    p.connected = false;
    p.socketId = null;
    p.disconnectedAt = Date.now();
    if (!room.players.some((x) => x.connected)) room.emptySince = Date.now();
    sync(room);
  }
}

// Einfache Missbrauchsbremse
const pinFails = new Map(); // ip -> {count, until}
function clientIp(socket) {
  const xf = socket.handshake.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return socket.handshake.address || 'unknown';
}

const VALID_KEY = /^[A-Za-z0-9_-]{8,64}$/;

io.on('connection', (socket) => {
  socket.data = socket.data || {};
  let bucket = 30;
  let lastRefill = Date.now();
  const rateOk = () => {
    const now = Date.now();
    bucket = Math.min(30, bucket + ((now - lastRefill) / 1000) * 10);
    lastRefill = now;
    if (bucket < 1) return false;
    bucket -= 1;
    return true;
  };

  const on = (event, handler) => {
    socket.on(event, (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!rateOk()) return reply({ error: 'Zu viele Aktionen – kurz durchatmen 🙂' });
      try {
        const res = handler(data && typeof data === 'object' ? data : {});
        reply(res || { ok: true });
      } catch (err) {
        console.error(`Fehler bei ${event}:`, err);
        reply({ error: 'Interner Fehler – bitte nochmal versuchen.' });
      }
    });
  };

  const ctx = () => {
    const { code, pid } = socket.data || {};
    const room = code && rooms.get(code);
    const p = room && findPlayer(room, pid);
    if (!room || !p) return null;
    return { room, p, isAdmin: room.adminId === p.id, g: room.game };
  };

  // ---------- Raum erstellen ----------
  on('createRoom', ({ name, pin, clientKey }) => {
    const ip = clientIp(socket);
    const f = pinFails.get(ip);
    if (f && f.until > Date.now()) return { error: 'Zu viele falsche PIN-Versuche. Bitte in ein paar Minuten nochmal.' };
    if (!HOST_PIN) return { error: 'Spiele erstellen ist deaktiviert: Auf dem Server ist keine HOST_PIN gesetzt.' };
    if (!pinMatches(pin)) {
      const cur = f && f.until > Date.now() ? f : { count: 0, until: 0 };
      cur.count += 1;
      if (cur.count >= PIN_MAX_FAILS) {
        cur.until = Date.now() + PIN_BLOCK_MS;
        cur.count = 0;
      }
      pinFails.set(ip, cur);
      return { error: 'Falsche Spielleiter-PIN.' };
    }
    pinFails.delete(ip);
    if (!VALID_KEY.test(String(clientKey || ''))) return { error: 'Ungültige Sitzung – bitte Seite neu laden.' };
    const nm = cleanText(name, MAX_NAME);
    if (!nm) return { error: 'Bitte gib deinen Namen ein.' };
    if (rooms.size >= MAX_ROOMS) return { error: 'Der Server ist gerade voll. Bitte später nochmal versuchen.' };
    const room = createRoom();
    const p = newPlayer(nm, clientKey, 'active');
    room.players.push(p);
    room.adminId = p.id;
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  // ---------- Beitreten ----------
  on('joinRoom', ({ code, name, clientKey }) => {
    const c = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const room = rooms.get(c);
    if (!room) return { error: 'Diesen Raum gibt es nicht (mehr). Code prüfen!' };
    if (!VALID_KEY.test(String(clientKey || ''))) return { error: 'Ungültige Sitzung – bitte Seite neu laden.' };
    const nm = cleanText(name, MAX_NAME);
    if (!nm) return { error: 'Bitte gib deinen Namen ein.' };

    // 1) Wiedererkennung über die gespeicherte Spieler-ID
    let p = room.players.find((x) => x.key === clientKey);
    if (p) {
      if (nm !== p.name && !nameTaken(room, nm, p.id) && room.phase === 'lobby') p.name = nm;
      attach(socket, room, p);
      sync(room);
      return { ok: true, code: room.code, resumed: true };
    }
    // 2) Gleicher Name, Spieler gerade offline -> Platz übernehmen (z. B. anderes Gerät / gelöschter Speicher)
    const same = room.players.find((x) => x.name.toLocaleLowerCase('de-DE') === nm.toLocaleLowerCase('de-DE'));
    if (same) {
      if (same.connected) return { error: 'Dieser Name ist schon vergeben. Bitte wähle einen anderen.' };
      same.key = clientKey;
      attach(socket, room, same);
      sync(room);
      return { ok: true, code: room.code, resumed: true };
    }
    // 3) Neu
    const active = activePlayers(room).length;
    const waiting = room.players.length - active;
    let status = 'active';
    if (room.phase !== 'lobby' || active >= MAX_PLAYERS) status = 'waiting';
    if (status === 'waiting' && waiting >= MAX_WAITING) return { error: 'Der Raum ist voll.' };
    p = newPlayer(nm, clientKey, status);
    room.players.push(p);
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  // ---------- Wiederverbinden ----------
  on('resume', ({ code, clientKey }) => {
    const c = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const room = rooms.get(c);
    if (!room) return { error: 'gone' };
    const p = room.players.find((x) => x.key === clientKey);
    if (!p || !VALID_KEY.test(String(clientKey || ''))) return { error: 'gone' };
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  on('leave', () => {
    const c = ctx();
    if (!c) return { ok: true };
    socket.data = {};
    removePlayer(c.room, c.p.id);
    return { ok: true };
  });

  // ---------- Admin: Lobby ----------
  on('kick', ({ pid }) => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter darf das.' };
    if (pid === c.p.id) return { error: 'Du kannst dich nicht selbst entfernen.' };
    const target = findPlayer(c.room, pid);
    if (!target) return { error: 'Spieler nicht gefunden.' };
    if (target.socketId) io.to(target.socketId).emit('kicked');
    removePlayer(c.room, pid);
    return { ok: true };
  });

  on('addCard', ({ a, b }) => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter darf Karten hinzufügen.' };
    if (c.room.phase !== 'lobby') return { error: 'Eigene Karten gehen nur in der Lobby.' };
    const ka = cleanText(a, MAX_CATEGORY);
    const kb = cleanText(b, MAX_CATEGORY);
    if (!ka || !kb) return { error: 'Bitte beide Kategorien ausfüllen.' };
    if (c.room.customCards.length >= MAX_CUSTOM_CARDS) return { error: `Maximal ${MAX_CUSTOM_CARDS} eigene Karten.` };
    c.room.customCards.push({ id: `eigen-${newId(4)}`, kategorien: [ka, kb], quelle: 'eigen', by: c.p.name });
    sync(c.room);
    return { ok: true };
  });

  on('removeCard', ({ id }) => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter darf das.' };
    if (c.room.phase !== 'lobby') return { error: 'Nur in der Lobby möglich.' };
    c.room.customCards = c.room.customCards.filter((x) => x.id !== id);
    sync(c.room);
    return { ok: true };
  });

  on('startGame', () => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter kann starten.' };
    if (c.room.phase !== 'lobby') return { error: 'Das Spiel läuft schon.' };
    const ready = c.room.players.filter((p) => p.status === 'active' && p.connected).length;
    if (ready < MIN_PLAYERS) return { error: `Mindestens ${MIN_PLAYERS} Spieler nötig.` };
    if (ready > MAX_PLAYERS) return { error: `Höchstens ${MAX_PLAYERS} Spieler.` };
    startGame(c.room);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Karte ziehen / Kategorie wählen ----------
  on('chooseCategory', ({ i }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'choosing' || !c.g.drawnCard) return { error: 'Gerade wird keine Kategorie gewählt.' };
    if (c.p.id !== c.g.drawerId && !c.isAdmin) return { error: 'Du bist gerade nicht dran.' };
    const idx = Number(i);
    if (idx !== 0 && idx !== 1) return { error: 'Ungültige Auswahl.' };
    chooseCategory(c.room, c.p, idx);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Begriffe eintragen ----------
  on('place', ({ cell, k, text }) => {
    const c = ctx();
    if (!c || !c.g || c.p.status !== 'active' || !c.p.grids) return { error: 'Du spielst gerade nicht mit.' };
    const maxK = maxWritableCard(c.room);
    if (maxK < 0) return { error: 'Gerade kann nichts eingetragen werden.' };
    const ci = Number(cell);
    const kk = Number(k);
    if (!Number.isInteger(ci) || ci < 0 || ci > 8) return { error: 'Ungültiges Feld.' };
    if (!Number.isInteger(kk) || kk < 0 || kk > maxK) return { error: 'Zu dieser Karte kann gerade nichts eingetragen werden.' };
    const grid = curGrid(c.room, c.p);
    if (grid[ci].v) return { error: 'Das Feld ist schon belegt.' };
    if (countFor(grid, kk) >= TERMS_PER_CARD) return { error: `Zu dieser Karte hast du schon ${TERMS_PER_CARD} Begriffe.` };
    const t = cleanText(text, MAX_TERM);
    if (!t) return { error: 'Bitte einen Begriff eingeben.' };
    grid[ci] = { v: t, k: kk, p: c.g.cardIndex };
    maybeAutoAdvance(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('edit', ({ cell, text }) => {
    const c = ctx();
    if (!c || !c.g || !c.p.grids) return { error: 'Du spielst gerade nicht mit.' };
    if (c.room.phase !== 'writing' && c.room.phase !== 'choosing') return { error: 'Gerade nicht möglich.' };
    const ci = Number(cell);
    if (!Number.isInteger(ci) || ci < 0 || ci > 8) return { error: 'Ungültiges Feld.' };
    const grid = curGrid(c.room, c.p);
    const cur = grid[ci];
    if (!cur.v) return { error: 'Das Feld ist leer.' };
    if (isLocked(c.room, cur)) return { error: 'Dieses Feld ist gesperrt.' };
    const t = cleanText(text, MAX_TERM);
    if (!t) grid[ci] = { v: '', k: null, p: null };
    else cur.v = t;
    maybeAutoAdvance(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('adminAdvance', () => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter darf weiterschalten.' };
    if (c.room.phase !== 'writing') return { error: 'Gerade nicht möglich.' };
    advance(c.room);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Manuelle Auswertung ----------
  on('linkRequest', ({ cell, target }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'review' || !c.p.grids) return { error: 'Gerade nicht möglich.' };
    const ci = Number(cell);
    const a = `${c.p.id}:${ci}`;
    const b = String(target || '');
    const ev = evaluate(c.room, false);
    const ea = ev.entries.get(a);
    const eb = ev.entries.get(b);
    if (!ea) return { error: 'Wähle zuerst eines deiner Felder.' };
    if (ea.color !== 'white') return { error: 'Verknüpfen kann man nur eigene weiße Felder.' };
    if (!eb) return { error: 'Begriff nicht gefunden.' };
    const why = canMerge(ev, a, b);
    if (why) return { error: why };
    const g = c.g;
    if (g.requests.some((r) => r.a === a && r.b === b)) return { error: 'Diese Anfrage läuft schon.' };
    // Pro eigenem Feld nur eine offene Anfrage
    g.requests = g.requests.filter((r) => r.a !== a);
    if (g.requests.filter((r) => r.from === c.p.id).length >= MAX_OPEN_REQUESTS) return { error: 'Zu viele offene Anfragen.' };
    g.requests.push({ id: newId(4), a, b, from: c.p.id, to: eb.pid });
    sync(c.room);
    return { ok: true };
  });

  on('linkCancel', ({ id }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'review') return { error: 'Gerade nicht möglich.' };
    c.g.requests = c.g.requests.filter((r) => !(r.id === id && r.from === c.p.id));
    sync(c.room);
    return { ok: true };
  });

  on('linkRespond', ({ id, accept }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'review') return { error: 'Gerade nicht möglich.' };
    const g = c.g;
    const req = g.requests.find((r) => r.id === id && r.to === c.p.id);
    if (!req) return { error: 'Anfrage nicht mehr vorhanden.' };
    g.requests = g.requests.filter((r) => r !== req);
    if (accept) {
      const ev = evaluate(c.room, false);
      const why = canMerge(ev, req.a, req.b);
      if (why) {
        sync(c.room);
        return { error: why };
      }
      g.links.push({ id: newId(4), a: req.a, b: req.b });
    }
    sync(c.room);
    return { ok: true };
  });

  on('unlink', ({ id }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'review') return { error: 'Gerade nicht möglich.' };
    const l = c.g.links.find((x) => x.id === id);
    if (!l) return { error: 'Verknüpfung nicht gefunden.' };
    const owners = [l.a.split(':')[0], l.b.split(':')[0]];
    if (!c.isAdmin && !owners.includes(c.p.id)) return { error: 'Das ist nicht deine Verknüpfung.' };
    c.g.links = c.g.links.filter((x) => x !== l);
    sync(c.room);
    return { ok: true };
  });

  on('endReview', () => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter beendet die Auswertung.' };
    if (c.room.phase !== 'review') return { error: 'Gerade nicht möglich.' };
    finishReview(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('nextStep', () => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter darf das.' };
    if (c.room.phase !== 'roundResult') return { error: 'Gerade nicht möglich.' };
    const g = c.g;
    if (g.gridIndex < GRIDS_PER_GAME - 1) {
      g.gridIndex += 1;
      g.cardIndex = 0;
      g.links = [];
      g.requests = [];
      beginChoosing(c.room);
    } else {
      c.room.phase = 'final';
      c.room.finalSince = Date.now();
    }
    sync(c.room);
    return { ok: true };
  });

  on('newGame', () => {
    const c = ctx();
    if (!c || !c.isAdmin) return { error: 'Nur der Spielleiter darf ein neues Spiel starten.' };
    const room = c.room;
    room.phase = 'lobby';
    room.game = null;
    room.finalSince = null;
    let active = 0;
    for (const p of room.players) {
      p.grids = null;
      if (active < MAX_PLAYERS) {
        p.status = 'active';
        active += 1;
      } else p.status = 'waiting';
    }
    sync(room);
    return { ok: true };
  });

  socket.on('disconnect', () => detach(socket));
});

// ------------------------------------------------------------------
// Aufräumen: Admin-Wechsel, Kartenzieher überspringen, alte Räume löschen
// ------------------------------------------------------------------
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    if (now - room.lastActive > ROOM_IDLE_MS) { deleteRoom(room, 'Der Raum wurde wegen Inaktivität geschlossen.'); continue; }
    if (room.emptySince && now - room.emptySince > ROOM_EMPTY_MS) { deleteRoom(room, 'Der Raum wurde geschlossen.'); continue; }
    if (room.phase === 'final' && room.finalSince && now - room.finalSince > ROOM_FINISHED_MS) { deleteRoom(room, 'Das Spiel ist vorbei – der Raum wurde geschlossen.'); continue; }

    let changed = false;
    const admin = findPlayer(room, room.adminId);
    if (!admin || (!admin.connected && admin.disconnectedAt && now - admin.disconnectedAt > ADMIN_GRACE_MS)) {
      if (pickNewAdmin(room)) changed = true;
    }
    if (room.phase === 'choosing' && room.game) {
      const d = findPlayer(room, room.game.drawerId);
      if (!d || (!d.connected && d.disconnectedAt && now - d.disconnectedAt > DRAWER_GRACE_MS && now - room.game.drawerSince > DRAWER_GRACE_MS)) {
        const before = room.game.drawerId;
        nextDrawer(room);
        if (room.game.drawerId !== before) changed = true;
      }
    }
    if (changed) sync(room);
  }
  for (const [ip, f] of pinFails) if (f.until && f.until < now) pinFails.delete(ip);
}, 5000).unref();

server.listen(PORT, () => {
  console.log(`Radlers Dito läuft auf Port ${PORT}`);
  if (!HOST_PIN) console.warn('ACHTUNG: HOST_PIN ist nicht gesetzt – niemand kann Spiele erstellen.');
});
