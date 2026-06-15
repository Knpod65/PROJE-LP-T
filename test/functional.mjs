import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectPolling, emitEvent, waitForEvent } from './socketio-polling.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.TEST_PORT || 3100);
const baseUrl = `http://127.0.0.1:${port}`;
const pin = '1234';
const hostKey = 'functional-host-key';
let passed = 0;

function ok(condition, message) {
  assert.ok(condition, message);
  passed++;
  console.log(`✓ ${message}`);
}

async function waitForHealth() {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  throw new Error('Server did not become healthy');
}

async function hostJson(pathname) {
  const response = await fetch(`${baseUrl}${pathname}`, { headers:{ 'x-host-key':hostKey } });
  assert.equal(response.ok, true, `${pathname} returned ${response.status}`);
  return response.json();
}

const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    PIN: pin,
    HOST_KEY: hostKey,
    EVENT_ID: 'functional-test',
    EVENT_TITLE: 'Functional Test',
    PERSIST_DATA: 'false',
    RESULTS_THROTTLE_MS: '80',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', chunk => process.stdout.write(`[server] ${chunk}`));
child.stderr.on('data', chunk => process.stderr.write(`[server] ${chunk}`));

try {
  await waitForHealth();
  ok(true, 'health endpoint is ready');

  const publicConfig = await fetch(`${baseUrl}/api/public`).then(response => response.json());
  ok(publicConfig.eventTitle === 'Functional Test', 'public event config is available');

  const deniedConfig = await fetch(`${baseUrl}/api/host/config`);
  ok(deniedConfig.status === 401, 'host config rejects requests without host key');

  const wrongParticipant = await connectPolling(baseUrl);
  await emitEvent(wrongParticipant, 'participant:hello', { pin:'0000', clientId:'wrong_client_0001' });
  const denied = await waitForEvent(wrongParticipant, 'join:denied');
  ok(denied.reason === 'pin', 'wrong participant PIN is rejected');

  const host = await connectPolling(baseUrl);
  await emitEvent(host, 'host:hello', { hostKey });
  const hostReady = await waitForEvent(host, 'host:ready');
  ok(hostReady.eventId === 'functional-test', 'host key authorizes host socket');

  const participant = await connectPolling(baseUrl);
  await emitEvent(participant, 'participant:hello', { pin, clientId:'participant_0001', name:'Tester' });
  const joined = await waitForEvent(participant, 'join:ok');
  ok(joined.eventTitle === 'Functional Test', 'participant joins with correct PIN');
  await waitForEvent(participant, 'question:new');

  await emitEvent(host, 'host:question', {
    type:'mc', text:'เลือกคำตอบ', options:['A','B'], optionImages:['',''], correctIndex:1,
  });
  const lockedQuestion = await waitForEvent(participant, 'question:new');
  ok(lockedQuestion.locked === true, 'new question starts locked');
  ok(!Object.hasOwn(lockedQuestion, 'correctIndex'), 'correct answer is stripped from participant payload');

  await emitEvent(host, 'host:unlock');
  const openQuestion = await waitForEvent(participant, 'question:new');
  ok(openQuestion.locked === false, 'host can unlock answering');

  await emitEvent(participant, 'participant:answer', { answer:1 });
  const ack = await waitForEvent(participant, 'answer:ack');
  ok(ack.duplicate === false, 'first answer is acknowledged and stored');

  await new Promise(resolve => setTimeout(resolve, 150));
  let summary = await hostJson('/api/host/summary');
  ok(summary.results.total === 1, 'host summary reports one unique response');
  ok(summary.results.counts[1] === 1, 'multiple-choice aggregation is correct');

  const reconnect = await connectPolling(baseUrl);
  await emitEvent(reconnect, 'participant:hello', { pin, clientId:'participant_0001', name:'Tester' });
  await waitForEvent(reconnect, 'join:ok');
  const reconnectQuestion = await waitForEvent(reconnect, 'question:new');
  ok(reconnectQuestion.hasAnswered === true, 'stable client ID restores answered state after reconnect');

  await emitEvent(reconnect, 'participant:answer', { answer:0 });
  const duplicateAck = await waitForEvent(reconnect, 'answer:ack');
  ok(duplicateAck.duplicate === true, 'duplicate answer does not create a second vote');
  summary = await hostJson('/api/host/summary');
  ok(summary.results.total === 1 && summary.results.counts[1] === 1, 'duplicate answer leaves aggregate unchanged');

  const csvResponse = await fetch(`${baseUrl}/api/export.csv`, { headers:{ 'x-host-key':hostKey } });
  const csv = await csvResponse.text();
  ok(csvResponse.ok && csv.includes('participant_0001') && csv.includes('เลือกคำตอบ'), 'CSV export contains response data');

  const jsonResponse = await fetch(`${baseUrl}/api/export.json`, { headers:{ 'x-host-key':hostKey } });
  const json = await jsonResponse.json();
  ok(json.questions.length === 1 && json.questions[0].responses.length === 1, 'JSON export contains full event structure');

  await emitEvent(host, 'host:reset_results');
  const resetQuestion = await waitForEvent(participant, 'question:new');
  ok(resetQuestion.responseVersion === 2, 'reset increments response version so participants can answer again');

  await emitEvent(host, 'host:end');
  const ended = await waitForEvent(participant, 'question:new');
  ok(ended === null, 'ending a question returns participants to waiting state');

  console.log(`\nFunctional test passed: ${passed} checks.`);
} finally {
  child.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 250));
}
