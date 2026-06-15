import assert from 'node:assert/strict';

const RS = '\x1e';

function makeUrl(baseUrl, sid = '') {
  const url = new URL('/socket.io/', baseUrl);
  url.searchParams.set('EIO', '4');
  url.searchParams.set('transport', 'polling');
  url.searchParams.set('t', `${Date.now()}-${Math.random()}`);
  if (sid) url.searchParams.set('sid', sid);
  return url;
}

export async function connectPolling(baseUrl) {
  const response = await fetch(makeUrl(baseUrl));
  assert.equal(response.ok, true, `Engine.IO handshake failed: ${response.status}`);
  const text = await response.text();
  assert.equal(text.startsWith('0'), true, `Unexpected handshake packet: ${text.slice(0, 80)}`);
  const handshake = JSON.parse(text.slice(1));
  const client = { baseUrl, sid: handshake.sid, eventQueue: [] };
  await postPacket(client, '40');
  await pollUntil(client, packets => packets.some(packet => packet.startsWith('40')), 5000);
  return client;
}

export async function postPacket(client, packet) {
  const response = await fetch(makeUrl(client.baseUrl, client.sid), {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=UTF-8' },
    body: packet,
  });
  assert.equal(response.ok, true, `Engine.IO POST failed: ${response.status}`);
  return response.text();
}

export async function emitEvent(client, eventName, payload) {
  return postPacket(client, `42${JSON.stringify([eventName, payload])}`);
}

export async function poll(client, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(makeUrl(client.baseUrl, client.sid), { signal: controller.signal });
    assert.equal(response.ok, true, `Engine.IO poll failed: ${response.status}`);
    const text = await response.text();
    return text.split(RS).filter(Boolean);
  } finally {
    clearTimeout(timer);
  }
}

export async function pollUntil(client, predicate, timeoutMs = 5000) {
  const started = Date.now();
  const collected = [];
  while (Date.now() - started < timeoutMs) {
    try {
      const packets = await poll(client, Math.min(1200, timeoutMs - (Date.now() - started)));
      collected.push(...packets);
      if (predicate(collected)) return collected;
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  }
  throw new Error(`Timed out waiting for Socket.IO packet. Received: ${collected.join(' | ').slice(0, 500)}`);
}

export function parseEvents(packets) {
  const events = [];
  for (const packet of packets) {
    if (!packet.startsWith('42')) continue;
    const value = JSON.parse(packet.slice(2));
    events.push({ name: value[0], data: value[1] });
  }
  return events;
}

export async function waitForEvent(client, eventName, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const queuedIndex = client.eventQueue.findIndex(event => event.name === eventName);
    if (queuedIndex >= 0) return client.eventQueue.splice(queuedIndex, 1)[0].data;
    try {
      const packets = await poll(client, Math.min(1200, timeoutMs - (Date.now() - started)));
      client.eventQueue.push(...parseEvents(packets));
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  }
  throw new Error(`Timed out waiting for Socket.IO event: ${eventName}`);
}
