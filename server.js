'use strict';

const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

const PORT = clampInt(process.env.PORT, 1, 65535, 3000);
const EVENT_PIN = String(process.env.PIN || Math.floor(1000 + Math.random() * 9000));
const HOST_KEY = String(process.env.HOST_KEY || crypto.randomBytes(4).toString('hex'));
const EVENT_ID = sanitizeId(process.env.EVENT_ID || 'current-event');
const EVENT_TITLE = String(process.env.EVENT_TITLE || 'Live Poll').slice(0, 120);
const PUBLIC_URL = normalizeBaseUrl(process.env.PUBLIC_URL || '');
const HOST_IP = String(process.env.HOST_IP || '').trim();
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const DATA_FILE = path.join(DATA_DIR, `${EVENT_ID}.json`);
const PERSIST_DATA = process.env.PERSIST_DATA !== 'false';
const ALLOW_ANSWER_CHANGES = process.env.ALLOW_ANSWER_CHANGES === 'true';
const RESULTS_THROTTLE_MS = clampInt(process.env.RESULTS_THROTTLE_MS, 50, 2000, 200);
const MAX_HTTP_BUFFER_SIZE = clampInt(process.env.MAX_HTTP_BUFFER_SIZE, 4096, 1024 * 1024, 32 * 1024);
const MAX_OPEN_LENGTH = clampInt(process.env.MAX_OPEN_LENGTH, 20, 2000, 240);

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: MAX_HTTP_BUFFER_SIZE,
  pingInterval: 25000,
  pingTimeout: 20000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: true,
  },
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    eventId: EVENT_ID,
    eventTitle: EVENT_TITLE,
    activeParticipants: getActiveParticipantCount(),
    joinedParticipants: participants.size,
    currentQuestionId: currentQuestion ? currentQuestion.id : null,
    persistence: PERSIST_DATA,
  });
});

app.get('/api/public', (req, res) => {
  res.json({
    eventId: EVENT_ID,
    eventTitle: EVENT_TITLE,
    joinUrl: buildJoinUrl(req),
  });
});

app.get('/api/host/config', async (req, res) => {
  if (!isValidHostKey(getRequestHostKey(req))) return res.status(401).json({ error: 'invalid_host_key' });

  try {
    const url = buildJoinUrl(req);
    const dataUrl = await QRCode.toDataURL(url, { width: 320, margin: 1 });
    res.json({
      eventId: EVENT_ID,
      eventTitle: EVENT_TITLE,
      url,
      dataUrl,
      pin: EVENT_PIN,
      persistence: PERSIST_DATA,
    });
  } catch (error) {
    res.status(500).json({ error: 'qr_generation_failed', message: error.message });
  }
});

app.get('/api/presets', (req, res) => {
  if (!isValidHostKey(getRequestHostKey(req))) return res.status(401).json({ error: 'invalid_host_key' });

  try {
    const file = path.join(__dirname, 'presets.json');
    if (!fs.existsSync(file)) return res.json([]);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    res.json(Array.isArray(data) ? data : []);
  } catch (error) {
    res.status(500).json({ error: 'preset_read_failed', message: error.message });
  }
});

app.get('/api/host/summary', (req, res) => {
  if (!isValidHostKey(getRequestHostKey(req))) return res.status(401).json({ error: 'invalid_host_key' });
  res.json(buildHostState());
});

app.get('/api/export.json', (req, res) => {
  if (!isValidHostKey(getRequestHostKey(req))) return res.status(401).json({ error: 'invalid_host_key' });
  const snapshot = buildSnapshot();
  const filename = `${EVENT_ID}-${dateStamp()}.json`;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(JSON.stringify(snapshot, null, 2));
});

app.get('/api/export.csv', (req, res) => {
  if (!isValidHostKey(getRequestHostKey(req))) return res.status(401).json({ error: 'invalid_host_key' });
  const filename = `${EVENT_ID}-${dateStamp()}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(`\uFEFF${buildCsvExport()}`);
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
}));

app.get('/', (req, res) => res.redirect('/join'));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/join', (req, res) => res.sendFile(path.join(__dirname, 'public', 'join.html')));

let sessionStartedAt = new Date().toISOString();
let currentQuestion = null;
const questions = [];
const responsesByQuestion = new Map();
const participants = new Map();
const clientIdBySocketId = new Map();
const activeSocketsByClientId = new Map();
let persistTimer = null;
let resultsTimer = null;

loadPersistedSession();

function clampInt(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function sanitizeId(value) {
  const clean = String(value || '').trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-');
  return clean.slice(0, 80) || 'current-event';
}

function normalizeBaseUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function dateStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function isValidHostKey(value) {
  return typeof value === 'string'
    && value.length === HOST_KEY.length
    && crypto.timingSafeEqual(Buffer.from(value), Buffer.from(HOST_KEY));
}

function getRequestHostKey(req) {
  return String(req.get('x-host-key') || req.query.key || '');
}

function getLocalIp() {
  if (HOST_IP) return HOST_IP;
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const score = /wi-?fi|wlan|ethernet|eth/i.test(name) ? 0 : 1;
      candidates.push({ address: entry.address, score, name });
    }
  }

  candidates.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return candidates[0] ? candidates[0].address : 'localhost';
}

function buildBaseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  if (req) {
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const protocol = forwardedProto || req.protocol || 'http';
    const host = req.get('host');
    if (host && !/^(localhost|127\.0\.0\.1|\[::1\])(?::|$)/i.test(host)) {
      return `${protocol}://${host}`;
    }
  }
  return `http://${getLocalIp()}:${PORT}`;
}

function buildJoinUrl(req) {
  return `${buildBaseUrl(req)}/join`;
}

function getResponseMap(questionId) {
  if (!responsesByQuestion.has(questionId)) responsesByQuestion.set(questionId, new Map());
  return responsesByQuestion.get(questionId);
}

function getActiveParticipantCount() {
  let count = 0;
  for (const sockets of activeSocketsByClientId.values()) {
    if (sockets.size > 0) count++;
  }
  return count;
}

function stripAnswer(question, hasAnswered = false) {
  if (!question) return null;
  const { correctIndex, ...safeQuestion } = question;
  return { ...safeQuestion, hasAnswered };
}

function buildResults(question = currentQuestion) {
  if (!question) return { type: null, total: 0 };
  const responseMap = getResponseMap(question.id);
  const records = [...responseMap.values()];
  const total = records.length;

  if (question.type === 'mc') {
    const counts = question.options.map(() => 0);
    for (const record of records) {
      if (Number.isInteger(record.answer) && counts[record.answer] !== undefined) counts[record.answer]++;
    }
    return {
      questionId: question.id,
      type: 'mc',
      total,
      options: question.options,
      optionImages: question.optionImages || [],
      correctIndex: question.correctIndex,
      counts,
      responseVersion: question.responseVersion,
    };
  }

  const wordCounts = {};
  const texts = records.map(record => String(record.answer));
  const stopwords = new Set([
    'the', 'a', 'an', 'is', 'are', 'and', 'or', 'to', 'of', 'in', 'on', 'for',
    'ที่', 'และ', 'เป็น', 'ของ', 'ใน', 'กับ', 'ได้', 'มี', 'ไม่', 'จะ', 'ว่า', 'ก็', 'อยาก',
  ]);

  for (const text of texts) {
    text.toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(word => word && !stopwords.has(word))
      .forEach(word => { wordCounts[word] = (wordCounts[word] || 0) + 1; });
  }

  return {
    questionId: question.id,
    type: 'open',
    total,
    texts: texts.slice(-100),
    hiddenTextCount: Math.max(0, texts.length - 100),
    wordCounts,
    responseVersion: question.responseVersion,
  };
}

function buildHostState() {
  return {
    eventId: EVENT_ID,
    eventTitle: EVENT_TITLE,
    question: currentQuestion,
    results: buildResults(),
    participantCount: getActiveParticipantCount(),
    joinedCount: participants.size,
    questionCount: questions.length,
    persistence: PERSIST_DATA,
  };
}

function emitParticipantCounts() {
  io.to('hosts').emit('participants:count', {
    active: getActiveParticipantCount(),
    joined: participants.size,
  });
}

function emitResultsNow() {
  if (resultsTimer) clearTimeout(resultsTimer);
  resultsTimer = null;
  io.to('hosts').emit('results:update', buildResults());
}

function scheduleResultsUpdate() {
  if (resultsTimer) return;
  resultsTimer = setTimeout(emitResultsNow, RESULTS_THROTTLE_MS);
}

function makeQuestion(data) {
  if (!data || !data.text || (data.type !== 'mc' && data.type !== 'open')) return null;

  const text = String(data.text).trim().slice(0, 500);
  if (!text) return null;

  let options = [];
  let optionImages = [];
  let correctIndex = null;

  if (data.type === 'mc') {
    options = (Array.isArray(data.options) ? data.options : [])
      .map(option => String(option || '').trim().slice(0, 140))
      .filter(Boolean)
      .slice(0, 10);

    if (options.length < 2) return null;

    optionImages = (Array.isArray(data.optionImages) ? data.optionImages : [])
      .slice(0, options.length)
      .map(value => String(value || '').trim().slice(0, 500));

    while (optionImages.length < options.length) optionImages.push('');

    if (Number.isInteger(data.correctIndex) && data.correctIndex >= 0 && data.correctIndex < options.length) {
      correctIndex = data.correctIndex;
    }
  }

  return {
    id: `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    order: questions.length + 1,
    type: data.type,
    text,
    options,
    optionImages,
    correctIndex,
    locked: true,
    responseVersion: 1,
    createdAt: new Date().toISOString(),
    endedAt: null,
  };
}

function validateClientId(value) {
  const clientId = String(value || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(clientId)) return null;
  return clientId;
}

function joinParticipantSocket(socket, clientId, name) {
  const oldClientId = clientIdBySocketId.get(socket.id);
  if (oldClientId && oldClientId !== clientId) leaveParticipantSocket(socket.id);

  clientIdBySocketId.set(socket.id, clientId);
  socket.data.clientId = clientId;
  socket.join('participants');

  if (!activeSocketsByClientId.has(clientId)) activeSocketsByClientId.set(clientId, new Set());
  activeSocketsByClientId.get(clientId).add(socket.id);

  const now = new Date().toISOString();
  const existing = participants.get(clientId);
  participants.set(clientId, {
    clientId,
    name: String(name || existing?.name || '').trim().slice(0, 60),
    joinedAt: existing?.joinedAt || now,
    lastSeenAt: now,
  });
}

function leaveParticipantSocket(socketId) {
  const clientId = clientIdBySocketId.get(socketId);
  if (!clientId) return;

  clientIdBySocketId.delete(socketId);
  const sockets = activeSocketsByClientId.get(clientId);
  if (sockets) {
    sockets.delete(socketId);
    if (sockets.size === 0) activeSocketsByClientId.delete(clientId);
  }

  const participant = participants.get(clientId);
  if (participant) participant.lastSeenAt = new Date().toISOString();
}

function allowEvent(socket, key, limit, windowMs) {
  const now = Date.now();
  if (!socket.data.rateLimits) socket.data.rateLimits = new Map();
  const state = socket.data.rateLimits.get(key);

  if (!state || now - state.startedAt >= windowMs) {
    socket.data.rateLimits.set(key, { startedAt: now, count: 1 });
    return true;
  }

  state.count++;
  return state.count <= limit;
}

function requireHost(socket) {
  if (socket.data.isHost === true) return true;
  socket.emit('host:denied', { reason: 'unauthorized' });
  return false;
}

function buildSnapshot() {
  return {
    schemaVersion: 1,
    event: {
      id: EVENT_ID,
      title: EVENT_TITLE,
      startedAt: sessionStartedAt,
      generatedAt: new Date().toISOString(),
    },
    participants: [...participants.values()],
    questions: questions.map(question => ({
      ...question,
      responses: [...getResponseMap(question.id).entries()].map(([clientId, record]) => ({
        clientId,
        participantName: participants.get(clientId)?.name || '',
        ...record,
      })),
    })),
  };
}

function buildCsvExport() {
  const headers = [
    'event_id', 'event_title', 'question_id', 'question_order', 'question_type',
    'question_text', 'option_index', 'answer', 'answer_label', 'client_id',
    'participant_name', 'submitted_at', 'updated_at',
  ];
  const rows = [headers];

  for (const question of questions) {
    const responseMap = getResponseMap(question.id);
    if (responseMap.size === 0) {
      rows.push([
        EVENT_ID, EVENT_TITLE, question.id, question.order, question.type, question.text,
        '', '', '', '', '', '', '',
      ]);
      continue;
    }

    for (const [clientId, record] of responseMap.entries()) {
      const optionIndex = question.type === 'mc' ? record.answer : '';
      const answerLabel = question.type === 'mc' ? (question.options[record.answer] || '') : record.answer;
      rows.push([
        EVENT_ID,
        EVENT_TITLE,
        question.id,
        question.order,
        question.type,
        question.text,
        optionIndex,
        record.answer,
        answerLabel,
        clientId,
        participants.get(clientId)?.name || '',
        record.submittedAt,
        record.updatedAt,
      ]);
    }
  }

  return rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function schedulePersist() {
  if (!PERSIST_DATA) return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(persistSession, 400);
}

function persistSession() {
  persistTimer = null;
  if (!PERSIST_DATA) return;

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tempFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(buildSnapshot(), null, 2), 'utf8');
    if (process.platform === 'win32' && fs.existsSync(DATA_FILE)) fs.rmSync(DATA_FILE, { force: true });
    fs.renameSync(tempFile, DATA_FILE);
  } catch (error) {
    console.error('[persistence] Failed to save session:', error.message);
  }
}

function loadPersistedSession() {
  if (!PERSIST_DATA || !fs.existsSync(DATA_FILE)) return;

  try {
    const snapshot = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    sessionStartedAt = snapshot?.event?.startedAt || sessionStartedAt;

    for (const participant of snapshot.participants || []) {
      const clientId = validateClientId(participant.clientId);
      if (!clientId) continue;
      participants.set(clientId, {
        clientId,
        name: String(participant.name || '').slice(0, 60),
        joinedAt: participant.joinedAt || sessionStartedAt,
        lastSeenAt: participant.lastSeenAt || participant.joinedAt || sessionStartedAt,
      });
    }

    for (const rawQuestion of snapshot.questions || []) {
      if (!rawQuestion || !rawQuestion.id || !rawQuestion.text) continue;
      const question = {
        id: String(rawQuestion.id),
        order: Number(rawQuestion.order) || questions.length + 1,
        type: rawQuestion.type === 'open' ? 'open' : 'mc',
        text: String(rawQuestion.text).slice(0, 500),
        options: Array.isArray(rawQuestion.options) ? rawQuestion.options.map(String) : [],
        optionImages: Array.isArray(rawQuestion.optionImages) ? rawQuestion.optionImages.map(String) : [],
        correctIndex: Number.isInteger(rawQuestion.correctIndex) ? rawQuestion.correctIndex : null,
        locked: rawQuestion.locked !== false,
        responseVersion: Number(rawQuestion.responseVersion) || 1,
        createdAt: rawQuestion.createdAt || sessionStartedAt,
        endedAt: rawQuestion.endedAt || null,
      };
      questions.push(question);
      const map = getResponseMap(question.id);
      for (const response of rawQuestion.responses || []) {
        const clientId = validateClientId(response.clientId);
        if (!clientId) continue;
        map.set(clientId, {
          answer: response.answer,
          submittedAt: response.submittedAt || question.createdAt,
          updatedAt: response.updatedAt || response.submittedAt || question.createdAt,
        });
      }
    }

    currentQuestion = [...questions].reverse().find(question => !question.endedAt) || null;
    console.log(`[persistence] Restored ${questions.length} questions and ${participants.size} participants.`);
  } catch (error) {
    console.error('[persistence] Failed to restore session:', error.message);
  }
}

io.on('connection', socket => {
  socket.on('host:hello', data => {
    if (!allowEvent(socket, 'host:hello', 8, 10000)) return socket.emit('host:denied', { reason: 'rate_limited' });
    if (!data || !isValidHostKey(data.hostKey)) return socket.emit('host:denied', { reason: 'invalid_key' });

    socket.data.isHost = true;
    socket.join('hosts');
    socket.emit('host:ready', buildHostState());
  });

  socket.on('participant:hello', data => {
    if (!allowEvent(socket, 'participant:hello', 8, 10000)) return socket.emit('join:denied', { reason: 'rate_limited' });
    if (!data || String(data.pin || '') !== EVENT_PIN) return socket.emit('join:denied', { reason: 'pin' });

    const clientId = validateClientId(data.clientId);
    if (!clientId) return socket.emit('join:denied', { reason: 'client_id' });

    joinParticipantSocket(socket, clientId, data.name);
    emitParticipantCounts();
    schedulePersist();

    const hasAnswered = currentQuestion ? getResponseMap(currentQuestion.id).has(clientId) : false;
    socket.emit('join:ok', {
      eventId: EVENT_ID,
      eventTitle: EVENT_TITLE,
      participantCount: getActiveParticipantCount(),
    });
    socket.emit('question:new', stripAnswer(currentQuestion, hasAnswered));
  });

  socket.on('host:question', data => {
    if (!requireHost(socket) || !allowEvent(socket, 'host:question', 12, 5000)) return;
    const question = makeQuestion(data);
    if (!question) return socket.emit('host:error', { message: 'invalid_question' });

    if (currentQuestion && !currentQuestion.endedAt) {
      currentQuestion.locked = true;
      currentQuestion.endedAt = new Date().toISOString();
    }

    currentQuestion = question;
    questions.push(question);
    getResponseMap(question.id);

    io.to('participants').emit('question:new', stripAnswer(question, false));
    io.to('hosts').emit('question:new', question);
    emitResultsNow();
    schedulePersist();
  });

  socket.on('host:unlock', () => {
    if (!requireHost(socket) || !currentQuestion) return;
    currentQuestion.locked = false;
    io.to('participants').emit('question:new', stripAnswer(currentQuestion, false));
    io.to('hosts').emit('question:new', currentQuestion);
    schedulePersist();
  });

  socket.on('host:lock', () => {
    if (!requireHost(socket) || !currentQuestion) return;
    currentQuestion.locked = true;
    io.to('participants').emit('question:new', stripAnswer(currentQuestion, false));
    io.to('hosts').emit('question:new', currentQuestion);
    schedulePersist();
  });

  socket.on('host:end', () => {
    if (!requireHost(socket)) return;
    if (currentQuestion) {
      currentQuestion.locked = true;
      currentQuestion.endedAt = new Date().toISOString();
    }
    currentQuestion = null;
    io.to('participants').emit('question:new', null);
    io.to('hosts').emit('question:new', null);
    emitResultsNow();
    schedulePersist();
  });

  socket.on('host:reset_results', () => {
    if (!requireHost(socket) || !currentQuestion) return;
    getResponseMap(currentQuestion.id).clear();
    currentQuestion.responseVersion += 1;
    io.to('participants').emit('question:new', stripAnswer(currentQuestion, false));
    io.to('hosts').emit('question:new', currentQuestion);
    emitResultsNow();
    schedulePersist();
  });

  socket.on('host:clear_event', () => {
    if (!requireHost(socket)) return;
    questions.length = 0;
    responsesByQuestion.clear();
    currentQuestion = null;
    sessionStartedAt = new Date().toISOString();
    participants.clear();
    for (const clientId of activeSocketsByClientId.keys()) {
      participants.set(clientId, { clientId, name: '', joinedAt: sessionStartedAt, lastSeenAt: sessionStartedAt });
    }
    io.to('participants').emit('question:new', null);
    io.to('hosts').emit('event:cleared', buildHostState());
    emitResultsNow();
    schedulePersist();
  });

  socket.on('participant:answer', payload => {
    if (!allowEvent(socket, 'participant:answer', 8, 3000)) {
      return socket.emit('answer:error', { reason: 'rate_limited' });
    }

    const clientId = socket.data.clientId;
    if (!clientId) return socket.emit('answer:error', { reason: 'not_joined' });
    if (!currentQuestion) return socket.emit('answer:error', { reason: 'no_question' });
    if (currentQuestion.locked) return socket.emit('answer:error', { reason: 'locked' });

    const responseMap = getResponseMap(currentQuestion.id);
    if (responseMap.has(clientId) && !ALLOW_ANSWER_CHANGES) {
      const existing = responseMap.get(clientId);
      return socket.emit('answer:ack', {
        questionId: currentQuestion.id,
        responseVersion: currentQuestion.responseVersion,
        savedAt: existing.updatedAt,
        duplicate: true,
      });
    }

    let answer;
    if (currentQuestion.type === 'mc') {
      const index = Number(payload && typeof payload === 'object' ? payload.answer : payload);
      if (!Number.isInteger(index) || index < 0 || index >= currentQuestion.options.length) {
        return socket.emit('answer:error', { reason: 'invalid_answer' });
      }
      answer = index;
    } else {
      const raw = payload && typeof payload === 'object' ? payload.answer : payload;
      const text = String(raw || '').trim().slice(0, MAX_OPEN_LENGTH);
      if (!text) return socket.emit('answer:error', { reason: 'invalid_answer' });
      answer = text;
    }

    const now = new Date().toISOString();
    const existing = responseMap.get(clientId);
    responseMap.set(clientId, {
      answer,
      submittedAt: existing?.submittedAt || now,
      updatedAt: now,
    });

    scheduleResultsUpdate();
    schedulePersist();
    socket.emit('answer:ack', {
      questionId: currentQuestion.id,
      responseVersion: currentQuestion.responseVersion,
      savedAt: now,
      duplicate: false,
    });
  });

  socket.on('disconnect', () => {
    leaveParticipantSocket(socket.id);
    emitParticipantCounts();
    schedulePersist();
  });
});

function shutdown(signal) {
  console.log(`\n${signal} received. Saving session and shutting down...`);
  if (resultsTimer) clearTimeout(resultsTimer);
  if (persistTimer) clearTimeout(persistTimer);
  persistSession();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, '0.0.0.0', () => {
  const baseUrl = PUBLIC_URL || `http://${getLocalIp()}:${PORT}`;
  console.log('============================================================');
  console.log('  Live Poll temporary event server is running');
  console.log('============================================================');
  console.log(`  Host panel:       ${PUBLIC_URL || `http://localhost:${PORT}`}/host`);
  console.log(`  Participant link: ${baseUrl}/join`);
  console.log(`  Join PIN:         ${EVENT_PIN}`);
  console.log(`  Host key:         ${HOST_KEY}`);
  console.log(`  Event ID:         ${EVENT_ID}`);
  console.log(`  Data file:        ${PERSIST_DATA ? DATA_FILE : 'disabled'}`);
  console.log('============================================================');
});
