import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectPolling, emitEvent, waitForEvent } from './socketio-polling.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.LOAD_PORT || 3200);
const clientsTarget = Number(process.env.CLIENTS || 300);
const concurrency = Number(process.env.CONCURRENCY || 30);
const baseUrl = `http://127.0.0.1:${port}`;
const pin = '2468';
const hostKey = 'load-test-host-key';

async function waitForHealth() {
  const started = Date.now();
  while (Date.now() - started < 12000) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Server did not become healthy');
}

async function summary() {
  const response = await fetch(`${baseUrl}/api/host/summary`, { headers:{ 'x-host-key':hostKey } });
  assert.equal(response.ok, true, `summary failed: ${response.status}`);
  return response.json();
}

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await summary();
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function mapBatches(count, batchSize, worker) {
  const results = [];
  for (let start = 0; start < count; start += batchSize) {
    const batch = [];
    for (let i = start; i < Math.min(start + batchSize, count); i++) batch.push(worker(i));
    results.push(...await Promise.all(batch));
  }
  return results;
}

const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT:String(port), PIN:pin, HOST_KEY:hostKey,
    EVENT_ID:'load-test', EVENT_TITLE:'Load Test',
    PERSIST_DATA:'false', RESULTS_THROTTLE_MS:'200',
  },
  stdio:['ignore','pipe','pipe'],
});
child.stderr.on('data', chunk => process.stderr.write(`[server] ${chunk}`));

try {
  await waitForHealth();
  const host = await connectPolling(baseUrl);
  await emitEvent(host, 'host:hello', { hostKey });
  await waitForEvent(host, 'host:ready');

  const connectStarted = performance.now();
  const clients = await mapBatches(clientsTarget, concurrency, async index => {
    const client = await connectPolling(baseUrl);
    await emitEvent(client, 'participant:hello', {
      pin,
      clientId:`load_client_${String(index).padStart(5,'0')}`,
      name:'',
    });
    return client;
  });
  await waitFor(value => value.joinedCount === clientsTarget, 20000, `${clientsTarget} joined participants`);
  const connectMs = performance.now() - connectStarted;

  await emitEvent(host, 'host:question', {
    type:'mc', text:'Load test question', options:['A','B','C','D'], optionImages:['','','',''], correctIndex:0,
  });
  await emitEvent(host, 'host:unlock');

  const answerStarted = performance.now();
  await mapBatches(clientsTarget, concurrency, index => emitEvent(clients[index], 'participant:answer', { answer:index % 4 }));
  const finalState = await waitFor(value => value.results.total === clientsTarget, 20000, `${clientsTarget} stored answers`);
  const answerMs = performance.now() - answerStarted;

  assert.equal(finalState.results.counts.reduce((sum, value) => sum + value, 0), clientsTarget);
  const report = {
    clients:clientsTarget,
    concurrency,
    connectMs:Math.round(connectMs),
    connectPerSecond:Number((clientsTarget / (connectMs / 1000)).toFixed(1)),
    answerMs:Math.round(answerMs),
    answersPerSecond:Number((clientsTarget / (answerMs / 1000)).toFixed(1)),
    finalCounts:finalState.results.counts,
    activeParticipants:finalState.participantCount,
    joinedParticipants:finalState.joinedCount,
  };
  console.log('\nLOAD TEST RESULT');
  console.log(JSON.stringify(report, null, 2));
} finally {
  child.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 250));
}
