const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;

// 4-digit PIN participants must enter to join (set PIN=1234 to fix it)
const EVENT_PIN = String(process.env.PIN || Math.floor(1000 + Math.random() * 9000));

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  // Cap incoming socket payloads (default is 1MB). Answers/questions are tiny,
  // so 10KB gives generous headroom while blocking oversized/abusive payloads.
  maxHttpBufferSize: 10 * 1024,
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => res.redirect('/join'));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/join', (req, res) => res.sendFile(path.join(__dirname, 'public', 'join.html')));

// ---- helpers -------------------------------------------------------------

function getLocalIp() {
  // Allow overriding on machines with multiple network adapters (Wi-Fi,
  // Ethernet, VPN, etc.) where auto-detection might pick the wrong one.
  if (process.env.HOST_IP) return process.env.HOST_IP;

  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

app.get('/api/qr', async (req, res) => {
  try {
    const ip = getLocalIp();
    const url = `http://${ip}:${PORT}/join`;
    const dataUrl = await QRCode.toDataURL(url, { width: 320, margin: 1 });
    res.json({ url, dataUrl, pin: EVENT_PIN });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/presets', (req, res) => {
  try {
    const file = path.join(__dirname, 'presets.json');
    if (!fs.existsSync(file)) return res.json([]);
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- in-memory state -------------------------------------------------------

let currentQuestion = null; // { id, type: 'mc' | 'open', text, options: [] }
const responses = new Map(); // socketId -> answer
const participantSockets = new Set();
const participantNames = new Map(); // socketId -> name

// Basic per-socket rate limiting (timestamps of last accepted event)
const lastAnswerAt = new Map(); // socketId -> ms timestamp
const lastHelloAt = new Map(); // socketId -> ms timestamp
const ANSWER_MIN_INTERVAL_MS = 150;
const HELLO_MIN_INTERVAL_MS = 300;

// ---- results broadcast throttling ------------------------------------------
// With ~300 participants answering in a burst, emitting + re-rendering the
// full results panel on every single answer is O(n^2) on the host page.
// Coalesce bursts into at most one broadcast per RESULTS_BROADCAST_MS.
const RESULTS_BROADCAST_MS = 200;
let resultsBroadcastTimer = null;
let resultsDirty = false;

function scheduleResultsBroadcast() {
  resultsDirty = true;
  if (resultsBroadcastTimer) return;
  resultsBroadcastTimer = setTimeout(() => {
    resultsBroadcastTimer = null;
    if (resultsDirty) {
      resultsDirty = false;
      io.to('hosts').emit('results:update', buildResults());
    }
  }, RESULTS_BROADCAST_MS);
}

function clearResultsBroadcast() {
  if (resultsBroadcastTimer) {
    clearTimeout(resultsBroadcastTimer);
    resultsBroadcastTimer = null;
  }
  resultsDirty = false;
}

function buildResults() {
  if (!currentQuestion) return { type: null, total: 0 };

  const total = responses.size;

  if (currentQuestion.type === 'mc') {
    const counts = currentQuestion.options.map(() => 0);
    for (const ans of responses.values()) {
      if (typeof ans === 'number' && counts[ans] !== undefined) counts[ans]++;
    }
    return {
      type: 'mc',
      total,
      options: currentQuestion.options,
      optionImages: currentQuestion.optionImages || [],
      correctIndex: currentQuestion.correctIndex,
      counts,
    };
  }

  // open-ended -> word cloud + raw responses
  const texts = [...responses.values()].map(String);
  const wordCounts = {};
  const STOPWORDS = new Set([
    'the', 'a', 'an', 'is', 'are', 'and', 'or', 'to', 'of', 'in', 'on', 'for',
    'ที่', 'และ', 'เป็น', 'ของ', 'ใน', 'กับ', 'ได้', 'มี', 'ไม่', 'จะ', 'ว่า'
  ]);

  for (const t of texts) {
    t.toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(w => w && !STOPWORDS.has(w))
      .forEach(w => { wordCounts[w] = (wordCounts[w] || 0) + 1; });
  }

  return { type: 'open', total, texts, wordCounts };
}

// remove correct-answer info before sending a question to participants
function stripAnswer(question) {
  if (!question) return null;
  const { correctIndex, ...rest } = question;
  return rest;
}

// ---- sockets ---------------------------------------------------------------

io.on('connection', (socket) => {
  socket.on('host:hello', () => {
    socket.join('hosts');
    socket.emit('state:init', {
      question: currentQuestion,
      results: buildResults(),
      participantCount: participantSockets.size,
    });
  });

  socket.on('participant:hello', (data) => {
    const now = Date.now();
    const lastHello = lastHelloAt.get(socket.id) || 0;
    if (now - lastHello < HELLO_MIN_INTERVAL_MS) return; // basic rate limit
    lastHelloAt.set(socket.id, now);

    const pin = data && data.pin;
    const name = data && data.name;

    if (String(pin) !== EVENT_PIN) {
      socket.emit('join:denied', { reason: 'pin' });
      return;
    }

    socket.join('participants');
    participantSockets.add(socket.id);
    if (name) participantNames.set(socket.id, String(name).slice(0, 40));
    io.to('hosts').emit('participants:count', participantSockets.size);
    socket.emit('join:ok');
    socket.emit('question:new', stripAnswer(currentQuestion));
  });

  socket.on('host:question', (data) => {
    if (!data || !data.text || (data.type !== 'mc' && data.type !== 'open')) return;

    let options = [];
    let optionImages = [];
    let correctIndex = null;

    if (data.type === 'mc') {
      options = (data.options || []).slice(0, 8).map(o => String(o).slice(0, 100));
      optionImages = (data.optionImages || [])
        .slice(0, options.length)
        .map(u => String(u || '').slice(0, 300));
      if (Number.isInteger(data.correctIndex) && data.correctIndex >= 0 && data.correctIndex < options.length) {
        correctIndex = data.correctIndex;
      }
    }

    currentQuestion = {
      id: Date.now(),
      type: data.type,
      text: String(data.text).slice(0, 300),
      options,
      optionImages,
      correctIndex,
      locked: true, // host must unlock before participants can submit answers
    };
    responses.clear();
    clearResultsBroadcast();

    io.to('participants').emit('question:new', stripAnswer(currentQuestion));
    io.to('hosts').emit('question:new', currentQuestion);
    io.to('hosts').emit('results:update', buildResults());
  });

  socket.on('host:unlock', () => {
    if (!currentQuestion) return;
    currentQuestion.locked = false;
    io.to('participants').emit('question:new', stripAnswer(currentQuestion));
    io.to('hosts').emit('question:new', currentQuestion);
  });

  socket.on('host:lock', () => {
    if (!currentQuestion) return;
    currentQuestion.locked = true;
    io.to('participants').emit('question:new', stripAnswer(currentQuestion));
    io.to('hosts').emit('question:new', currentQuestion);
  });

  socket.on('host:end', () => {
    currentQuestion = null;
    responses.clear();
    clearResultsBroadcast();
    io.emit('question:new', null);
    io.to('hosts').emit('results:update', buildResults());
  });

  socket.on('host:reset_results', () => {
    if (!currentQuestion) return;
    responses.clear();
    clearResultsBroadcast();
    io.to('hosts').emit('results:update', buildResults());
  });

  socket.on('participant:answer', (answer) => {
    if (!currentQuestion || currentQuestion.locked) return;

    const now = Date.now();
    const lastAnswer = lastAnswerAt.get(socket.id) || 0;
    if (now - lastAnswer < ANSWER_MIN_INTERVAL_MS) return; // basic rate limit
    lastAnswerAt.set(socket.id, now);

    if (currentQuestion.type === 'mc') {
      const idx = Number(answer);
      if (!Number.isInteger(idx) || idx < 0 || idx >= currentQuestion.options.length) return;
      responses.set(socket.id, idx);
    } else {
      const text = String(answer || '').trim().slice(0, 200);
      if (!text) return;
      responses.set(socket.id, text);
    }
    scheduleResultsBroadcast();
    socket.emit('answer:ack');
  });

  socket.on('disconnect', () => {
    lastAnswerAt.delete(socket.id);
    lastHelloAt.delete(socket.id);
    if (participantSockets.has(socket.id)) {
      participantSockets.delete(socket.id);
      participantNames.delete(socket.id);
      const hadResponse = responses.delete(socket.id);
      io.to('hosts').emit('participants:count', participantSockets.size);
      if (hadResponse) scheduleResultsBroadcast();
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIp();
  console.log('================================================');
  console.log('  Live Poll (Offline) server is running');
  console.log('================================================');
  console.log(`  Host panel (this computer):  http://localhost:${PORT}/host`);
  console.log(`  Participant link (LAN):      http://${ip}:${PORT}/join`);
  console.log(`  Join PIN:                     ${EVENT_PIN}`);
  console.log('================================================');
});
