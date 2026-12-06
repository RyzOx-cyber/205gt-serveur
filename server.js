import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';

/**
 * Serveur multijoueur — V2.
 * - Salons de 2 joueurs max, code du type 205GT482.
 * - Serveur « autoritaire » sur la gestion des salons/slots ; les positions sont relayées
 *   après validation (bornes, types). La logique de jeu autoritaire (pièces, conflits)
 *   arrivera avec la V3.
 * - Persistance : fichier JSON (server/data/rooms.json) — SOLUTION TEMPORAIRE.
 *   Elle ne survit pas aux hébergeurs à disque éphémère. À remplacer par une vraie base (V8).
 */

const PORT = process.env.PORT || 3000;
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim());
const __dir = dirname(fileURLToPath(import.meta.url));
const DATA = join(__dir, 'data', 'rooms.json');

/** @type {Map<string, any>} */
const rooms = new Map();

function loadRooms() {
  try {
    if (existsSync(DATA)) for (const r of JSON.parse(readFileSync(DATA, 'utf8'))) rooms.set(r.code, { ...r, members: new Map() });
  } catch (e) { console.warn('Lecture persistance impossible :', e.message); }
}
function saveRooms() {
  try {
    mkdirSync(dirname(DATA), { recursive: true });
    const out = [...rooms.values()].map((r) => ({ code: r.code, created: r.created, slots: r.slots }));
    writeFileSync(DATA, JSON.stringify(out));
  } catch (e) { console.warn('Écriture persistance impossible :', e.message); }
}
loadRooms();

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newCode() {
  for (let i = 0; i < 50; i++) {
    const code = '205GT' + Array.from({ length: 3 }, () => '0123456789'[Math.floor(Math.random() * 10)]).join('');
    if (!rooms.has(code)) return code;
  }
  return '205GT' + ALPHA[Math.floor(Math.random() * ALPHA.length)] + Date.now().toString().slice(-3);
}
const clean = (s) => String(s ?? '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 14) || 'Mécano';
const num = (v, lim) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0);

function snapshot(room) {
  return { code: room.code, players: [...room.members.values()].map((m) => ({ id: m.id, slot: m.slot, name: m.name, x: m.x, z: m.z, yaw: m.yaw })) };
}

const http = createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, rooms: rooms.size })); }
  res.writeHead(200); res.end('Peugeot 205 GT Restoration — serveur multijoueur');
});
const io = new Server(http, { cors: { origin: ORIGINS.includes('*') ? '*' : ORIGINS } });

io.on('connection', (socket) => {
  let current = null; // { room, member }

  const attach = (room, slot, name, token) => {
    const member = { id: socket.id, slot, name, token, x: null, z: null, yaw: 0 };
    room.members.set(socket.id, member);
    socket.join(room.code);
    current = { room, member };
    return member;
  };
  const freeSlot = (room) => {
    const used = new Set([...room.members.values()].map((m) => m.slot));
    return [0, 1].find((s) => !used.has(s));
  };

  socket.on('create-room', ({ name } = {}, ack) => {
    if (current) return ack?.({ ok: false, error: 'Déjà dans un salon.' });
    const code = newCode();
    const room = { code, created: Date.now(), slots: { 0: null, 1: null }, members: new Map() };
    rooms.set(code, room);
    const token = randomBytes(12).toString('hex');
    room.slots[0] = token;
    attach(room, 0, clean(name), token);
    saveRooms();
    ack?.({ ok: true, code, token, slot: 0 });
    socket.emit('room', snapshot(room));
  });

  socket.on('join-room', ({ code, name } = {}, ack) => {
    if (current) return ack?.({ ok: false, error: 'Déjà dans un salon.' });
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return ack?.({ ok: false, error: 'Salon introuvable.' });
    const slot = freeSlot(room);
    if (slot === undefined) return ack?.({ ok: false, error: 'Salon complet (2 joueurs max).' });
    const token = randomBytes(12).toString('hex');
    room.slots[slot] = token;
    attach(room, slot, clean(name), token);
    saveRooms();
    ack?.({ ok: true, code: room.code, token, slot });
    io.to(room.code).emit('room', snapshot(room));
  });

  // Reconnexion après coupure : le jeton rend sa place au joueur.
  socket.on('resume', ({ code, token } = {}) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || current) return;
    const slot = [0, 1].find((s) => room.slots[s] && room.slots[s] === token);
    if (slot === undefined) return;
    for (const [id, m] of room.members) if (m.slot === slot) room.members.delete(id);
    attach(room, slot, 'Mécano', token);
    io.to(room.code).emit('room', snapshot(room));
  });

  socket.on('state', (s = {}) => {
    if (!current) return;
    const m = current.member;
    m.x = num(s.x, 40); m.z = num(s.z, 40); m.yaw = num(s.yaw, 10);
    if (s.name) m.name = clean(s.name);
    const anim = ['idle', 'walk', 'run'].includes(s.anim) ? s.anim : 'idle';
    socket.to(current.room.code).volatile.emit('peer-state', { id: m.id, slot: m.slot, name: m.name, x: m.x, z: m.z, yaw: m.yaw, anim, crouch: !!s.crouch });
  });

  socket.on('chat', ({ text } = {}) => {
    if (!current) return;
    io.to(current.room.code).emit('chat', { from: current.member.name, text: String(text ?? '').slice(0, 200) });
  });

  const leave = () => {
    if (!current) return;
    const { room, member } = current;
    room.members.delete(socket.id);
    socket.to(room.code).emit('peer-left', { id: socket.id });
    socket.leave(room.code);
    current = null;
    void member;
  };
  socket.on('leave-room', leave);
  socket.on('disconnect', leave);
});

http.listen(PORT, () => console.log(`Serveur multijoueur sur le port ${PORT}`));