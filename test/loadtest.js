/**
 * Repeatable local load test for the Live Poll app.
 *
 * Simulates many participants joining with the event PIN, receiving an
 * MC question, and submitting answers once the host unlocks it - then
 * reports measured timings (not guesses).
 *
 * Usage (server must already be running):
 *   PIN=1234 node test/loadtest.js
 *
 * Optional env vars:
 *   URL          server URL              (default: http://localhost:3000)
 *   PIN          event PIN                (default: 1234)
 *   PARTICIPANTS number of simulated clients (default: 300)
 *   CONNECT_BATCH  clients connected per batch (default: 25)
 *   CONNECT_DELAY_MS  delay between batches in ms (default: 50)
 */

const { io } = require('socket.io-client');

const URL = process.env.URL || 'http://localhost:3000';
const PIN = process.env.PIN || '1234';
const PARTICIPANTS = Number(process.env.PARTICIPANTS || 300);
const CONNECT_BATCH = Number(process.env.CONNECT_BATCH || 25);
const CONNECT_DELAY_MS = Number(process.env.CONNECT_DELAY_MS || 50);

function now() {
  return Date.now();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log('================================================');
  console.log('  Live Poll load test');
  console.log('================================================');
  console.log(`  URL:          ${URL}`);
  console.log(`  PIN:          ${PIN}`);
  console.log(`  Participants: ${PARTICIPANTS}`);
  console.log('================================================');

  const t0 = now();

  // ---- 1. connect a "host" socket and host event listeners -----------------
  const host = io(URL, { transports: ['websocket'], forceNew: true });

  let resultsUpdates = 0;
  host.on('results:update', () => { resultsUpdates++; });

  await new Promise((resolve, reject) => {
    host.on('connect', () => { host.emit('host:hello'); resolve(); });
    host.on('connect_error', reject);
  });
  console.log(`[+${now() - t0}ms] host connected`);

  // ---- 2. connect N participant sockets in batches -------------------------
  const clients = [];
  const joinTimes = [];
  const ackTimes = [];
  let joined = 0;
  let denied = 0;
  let answered = 0;
  let questionReceivedAt = new Map(); // socket -> ms when unlocked question arrived

  function makeClient(i) {
    const socket = io(URL, { transports: ['websocket'], forceNew: true });

    socket.on('connect', () => {
      socket.emit('participant:hello', { pin: PIN, name: `LoadTest-${i}` });
    });

    socket.on('join:denied', () => {
      denied++;
    });

    socket.on('join:ok', () => {
      joined++;
      joinTimes.push(now() - t0);
    });

    socket.on('question:new', (q) => {
      if (q && q.type === 'mc' && q.locked === false) {
        questionReceivedAt.set(socket.id, now());
        // small random think-time so submissions don't land in one tick
        const delay = Math.floor(Math.random() * 300);
        setTimeout(() => {
          const idx = Math.floor(Math.random() * q.options.length);
          socket.emit('participant:answer', idx);
        }, delay);
      }
    });

    socket.on('answer:ack', () => {
      answered++;
      const sentAt = questionReceivedAt.get(socket.id) || now();
      ackTimes.push(now() - sentAt);
    });

    return socket;
  }

  for (let i = 0; i < PARTICIPANTS; i += CONNECT_BATCH) {
    const batch = [];
    for (let j = i; j < Math.min(i + CONNECT_BATCH, PARTICIPANTS); j++) {
      batch.push(makeClient(j));
    }
    clients.push(...batch);
    await sleep(CONNECT_DELAY_MS);
  }

  // wait for joins to settle
  await sleep(2000);
  const tJoinDone = now();
  console.log(`[+${tJoinDone - t0}ms] connected ${clients.length} clients, joined=${joined}, denied=${denied}`);

  // ---- 3. host sends a question (starts locked) ----------------------------
  host.emit('host:question', {
    type: 'mc',
    text: 'Load test question',
    options: ['A', 'B', 'C', 'D'],
    optionImages: [],
    correctIndex: 0,
  });
  await sleep(300);
  const tQuestionSent = now();
  console.log(`[+${tQuestionSent - t0}ms] question sent (locked)`);

  // ---- 4. host unlocks -> participants answer -------------------------------
  host.emit('host:unlock');
  const tUnlock = now();
  console.log(`[+${tUnlock - t0}ms] unlocked, waiting for answers...`);

  // wait until everyone answered or timeout
  const timeoutMs = 20000;
  const start = now();
  while (answered < joined && now() - start < timeoutMs) {
    await sleep(100);
  }
  const tAllAnswered = now();
  console.log(`[+${tAllAnswered - t0}ms] answered=${answered}/${joined} (timed out=${answered < joined})`);

  await sleep(500);

  // ---- 5. report -------------------------------------------------------------
  const sorted = (arr) => [...arr].sort((a, b) => a - b);
  const pct = (arr, p) => {
    if (!arr.length) return 0;
    const s = sorted(arr);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
  };
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

  console.log('================================================');
  console.log('  RESULTS');
  console.log('================================================');
  console.log(`  Clients connected:        ${clients.length}`);
  console.log(`  Joined (PIN accepted):    ${joined}`);
  console.log(`  Denied:                   ${denied}`);
  console.log(`  Time to all joined:       ${tJoinDone - t0}ms`);
  console.log(`  Answers received:         ${answered}/${joined}`);
  console.log(`  Time question->unlock:    ${tUnlock - tQuestionSent}ms`);
  console.log(`  Time unlock->all answered:${tAllAnswered - tUnlock}ms`);
  console.log(`  Answer ack latency avg:   ${avg(ackTimes).toFixed(1)}ms`);
  console.log(`  Answer ack latency p50:   ${pct(ackTimes, 50)}ms`);
  console.log(`  Answer ack latency p95:   ${pct(ackTimes, 95)}ms`);
  console.log(`  Answer ack latency max:   ${Math.max(0, ...ackTimes)}ms`);
  console.log(`  results:update broadcasts sent to host: ${resultsUpdates}`);
  console.log('================================================');

  // ---- cleanup -----------------------------------------------------------
  host.emit('host:end');
  await sleep(200);
  for (const c of clients) c.close();
  host.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
