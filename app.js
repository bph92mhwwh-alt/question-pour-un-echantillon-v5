import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const STORE_NAME = 'qpe-noel-persistent-data';
const STATE_KEY = 'main-project-v2';
const PIN = process.env.HOST_PASSWORD || '0000';
// Netlify Server does not always expose the same NETLIFY* environment flags as Functions.
// Use durable Netlify Blobs by default; opt into a local JSON file only for standalone local testing.
const useBlobs = process.env.QPE_LOCAL_STORAGE !== '1';
const localFile = path.resolve('.qpe-local-data.json');
let blobsStore;
async function getBlobStore() { if (!blobsStore) { const { getStore } = await import('@netlify/blobs'); blobsStore = getStore({ name: STORE_NAME, consistency: 'strong', region: 'eu-central-1' }); } return blobsStore; }

async function loadState() {
  if (useBlobs) {
    const store = await getBlobStore();
    return (await store.get(STATE_KEY, { type: 'json' })) || freshState();
  }
  try { return JSON.parse(await readFile(localFile, 'utf8')); }
  catch { return freshState(); }
}
async function saveState(state) {
  if (useBlobs) {
    const store = await getBlobStore();
    await store.setJSON(STATE_KEY, state);
  } else {
    await mkdir(path.dirname(localFile), { recursive: true });
    await writeFile(localFile, JSON.stringify(state, null, 2));
  }
}
function freshState() {
  return {
    slides: [{ id: id(), title: 'Bienvenue au quiz de Noël', body: 'Préparez-vous à jouer !', mode: 'none', duration: 0, options: ['Réponse A', 'Réponse B'], correct: '', notes: '', background: '#174b38', image: '', prize: false }],
    session: null,
    updatedAt: new Date().toISOString()
  };
}
function id() { return Math.random().toString(36).slice(2, 11); }
function roomCode() { return 'NOEL' + Math.floor(1000 + Math.random() * 9000); }
function json(data, status=200) { return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, no-cache, must-revalidate' } }); }
async function body(req) { try { return await req.json(); } catch { return {}; } }
function cleanSlide(s) { const { notes, correct, ...publicSlide } = s; return publicSlide; }
function publicState(state, playerToken='') {
  const session = state.session;
  if (!session) return { slides: state.slides.map(cleanSlide), session: null, updatedAt: state.updatedAt };
  const player = session.participants.find(p => p.token === playerToken);
  const slide = state.slides[session.currentSlide] || state.slides[0];
  const safeSession = {
    code: session.code, status: session.status, started: !!session.started, currentSlide: session.currentSlide,
    slide: slide ? cleanSlide(slide) : null, questionId: session.questionId,
    startedAt: session.startedAt, deadlineAt: session.deadlineAt, paused: session.paused,
    remainingMs: session.remainingMs, locked: session.locked, winner: session.winner,
    participants: session.participants.map(p => ({ name: p.name, id: p.id, submitted: session.responses.some(r => r.participantId === p.id && r.questionId === session.questionId) })),
    responseCount: session.responses.filter(r => r.questionId === session.questionId).length,
    hasSubmitted: !!(player && session.responses.some(r => r.participantId === player.id && r.questionId === session.questionId)),
    playerName: player?.name || null
  };
  return { slides: state.slides.map(cleanSlide), session: safeSession, updatedAt: state.updatedAt };
}
function hostAllowed(req, data) {
  // Accès animateur sans mot de passe, à la demande du propriétaire du quiz.
  return true;
}
function lockIfExpired(session) {
  if (!session || session.locked || session.paused || !session.deadlineAt) return false;
  if (Date.now() >= new Date(session.deadlineAt).getTime()) { session.locked = true; session.lockReason = 'timer'; return true; }
  return false;
}
function startQuestion(session, slideIndex, slides) {
  session.currentSlide = slideIndex;
  session.durationOverride = Number(slides?.[slideIndex]?.duration || 0);
  session.questionId = id();
  session.startedAt = new Date().toISOString();
  session.deadlineAt = Number(session.durationOverride ?? 0) > 0 ? new Date(Date.now() + Number(session.durationOverride) * 1000).toISOString() : null;
  session.paused = false;
  session.remainingMs = null;
  session.locked = false;
  session.lockReason = null;
  session.winner = null;
  session.launchParticipants = session.participants.map(p => p.id);
}

async function routeHandler(req) {
  const url = new URL(req.url);
  if (url.pathname === '/api/health') return json({ ok: true, service: 'qpe-noel', version: 2 });
  if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
  const data = await body(req);
  let state = await loadState();
  const method = req.method.toUpperCase();

  if (url.pathname === '/api/project' && method === 'GET') { if (!hostAllowed(req, data)) return json({ error: 'Mot de passe animateur incorrect.' }, 401); return json({ slides: state.slides, updatedAt: state.updatedAt }); }
  if (url.pathname === '/api/project' && method === 'POST') {
    if (!hostAllowed(req, data)) return json({ error: 'Mot de passe animateur incorrect.' }, 401);
    if (!Array.isArray(data.slides) || !data.slides.length) return json({ error: 'Le projet doit contenir au moins une diapositive.' }, 400);
    state.slides = data.slides.slice(0, 250).map(s => ({ ...s, id: s.id || id() }));
    state.updatedAt = new Date().toISOString(); await saveState(state);
    return json({ ok: true, updatedAt: state.updatedAt });
  }
  if (url.pathname === '/api/room' && method === 'POST') {
    if (!hostAllowed(req, data)) return json({ error: 'Mot de passe animateur incorrect.' }, 401);
    const code = roomCode();
    state.session = { code, status: 'active', started: false, participants: [], responses: [], currentSlide: 0, questionId: id(), startedAt: null, deadlineAt: null, paused: false, remainingMs: null, locked: true, winner: null, launchParticipants: [] };
    state.updatedAt = new Date().toISOString(); await saveState(state);
    return json({ ok: true, code, session: publicState(state).session });
  }
  if (url.pathname === '/api/join' && method === 'POST') {
    const code = String(data.code || '').trim().toUpperCase();
    const name = String(data.name || '').trim().slice(0, 30);
    if (!name) return json({ error: 'Saisis ton prénom.' }, 400);
    if (!state.session || state.session.code !== code || state.session.status !== 'active') return json({ error: 'Code de salon introuvable ou partie terminée.' }, 404);
    const duplicate = state.session.participants.find(p => p.name.toLocaleLowerCase('fr') === name.toLocaleLowerCase('fr'));
    const participant = { id: id(), token: id() + id(), name: duplicate ? `${name} (${state.session.participants.length + 1})` : name, joinedAt: new Date().toISOString() };
    state.session.participants.push(participant);
    state.updatedAt = new Date().toISOString(); await saveState(state);
    return json({ ok: true, token: participant.token, name: participant.name, state: publicState(state, participant.token) });
  }
  if (url.pathname === '/api/state' && method === 'GET') {
    const code = String(url.searchParams.get('code') || '').toUpperCase();
    const token = url.searchParams.get('token') || '';
    if (code && (!state.session || state.session.code !== code)) return json({ error: 'Salon introuvable.' }, 404);
    if (lockIfExpired(state.session)) { state.updatedAt = new Date().toISOString(); await saveState(state); }
    return json(publicState(state, token));
  }
  if (url.pathname === '/api/answer' && method === 'POST') {
    const s = state.session;
    if (!s || s.code !== String(data.code || '').toUpperCase()) return json({ error: 'Salon introuvable.' }, 404);
    lockIfExpired(s);
    if (s.locked) { await saveState(state); return json({ error: 'Le temps est écoulé ou les réponses sont clôturées.' }, 409); }
    const p = s.participants.find(x => x.token === data.token);
    if (!p) return json({ error: 'Participant non reconnu.' }, 403);
    if (!(s.launchParticipants || []).includes(p.id)) return json({ error: 'Cette question a déjà commencé. Tu pourras répondre à la prochaine.' }, 409);
    if (s.responses.some(r => r.participantId === p.id && r.questionId === s.questionId)) return json({ error: 'Tu as déjà validé ta réponse.' }, 409);
    const slide = state.slides[s.currentSlide];
    if (!s.started) return json({ error: 'La question n’a pas encore été lancée.' }, 409);
    if (!slide || !['written', 'multiple'].includes(slide.mode)) return json({ error: 'Cette diapositive ne prend pas de réponse écrite.' }, 400);
    const answer = String(data.answer || '').trim().slice(0, 500);
    if (!answer) return json({ error: 'Ta réponse est vide.' }, 400);
    if (slide.mode === 'multiple' && !(slide.options || []).includes(answer)) return json({ error: 'Choix non valide.' }, 400);
    const receivedAt = new Date().toISOString();
    s.responses.push({ id: id(), participantId: p.id, playerName: p.name, answer, receivedAt, elapsedMs: Math.max(0, Date.now() - new Date(s.startedAt).getTime()), questionId: s.questionId });
    const expected = new Set(s.launchParticipants || []);
    const answered = new Set(s.responses.filter(r => r.questionId === s.questionId).map(r => r.participantId));
    if (expected.size > 0 && [...expected].every(pid => answered.has(pid))) { s.locked = true; s.lockReason = 'all-answered'; }
    state.updatedAt = receivedAt; await saveState(state);
    return json({ ok: true, locked: s.locked });
  }
  if (url.pathname === '/api/control' && method === 'POST') {
    if (!hostAllowed(req, data)) return json({ error: 'Mot de passe animateur incorrect.' }, 401);
    const s = state.session; if (!s) return json({ error: 'Aucun salon actif.' }, 409);
    lockIfExpired(s);
    const action = data.action;
    if (action === 'start') { s.started = true; startQuestion(s, s.currentSlide, state.slides); }
    else if (action === 'next' || action === 'prev') {
      s.started = true; const idx = Math.max(0, Math.min(state.slides.length - 1, s.currentSlide + (action === 'next' ? 1 : -1)));
      if (idx === s.currentSlide) return json({ ok: true, state: publicState(state) });
      startQuestion(s, idx, state.slides);
    } else if (action === 'pause') {
      if (!s.locked && !s.paused && s.deadlineAt) { s.remainingMs = Math.max(0, new Date(s.deadlineAt).getTime() - Date.now()); s.paused = true; s.deadlineAt = null; }
      else if (s.paused) { s.paused = false; s.deadlineAt = new Date(Date.now() + Number(s.remainingMs || 0)).toISOString(); }
    } else if (action === 'lock') { s.locked = true; s.lockReason = 'host'; }
    else if (action === 'winner') { const r = s.responses.find(x => x.playerName === data.name && x.questionId === s.questionId); const p = s.participants.find(x => x.name === data.name); if (!r && !p) return json({ error: 'Participant introuvable.' }, 404); s.winner = String(data.name).slice(0,30); }
    else if (action === 'clear-winner') s.winner = null;
    else return json({ error: 'Action inconnue.' }, 400);
    state.updatedAt = new Date().toISOString(); await saveState(state);
    return json({ ok: true, state: publicState(state) });
  }
  if (url.pathname === '/api/host-state' && method === 'GET') {
    if (lockIfExpired(state.session)) { state.updatedAt = new Date().toISOString(); await saveState(state); }
    return json({ slides: state.slides, session: state.session, updatedAt: state.updatedAt });
  }
  return json({ error: 'Route API inconnue.' }, 404);
}

// Serialize writes within the single Netlify Server instance used by the Free/Personal Early Access tier.
let writeQueue = Promise.resolve();
export default function handler(req) {
  if (req.method !== 'POST') return routeHandler(req);
  const task = writeQueue.then(() => routeHandler(req));
  writeQueue = task.catch(() => {});
  return task;
}
