// A friend on a managed invite gets the same speech settings as someone with
// their own ElevenLabs key: the names and terms in their documents, and the
// pause length that matches the Auto Answer pace. No platform branch here.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';

const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
await once(server, 'listening');
const saved = process.env.OPENHELP_API_URL;
process.env.OPENHELP_API_URL = 'http://127.0.0.1:' + server.address().port;
const { OpenHelpProSTT } = await import('../../../dist-electron/electron/audio/OpenHelpProSTT.js');
after(() => {
  if (saved === undefined) delete process.env.OPENHELP_API_URL; else process.env.OPENHELP_API_URL = saved;
  for (const ws of server.clients) ws.terminate();
  server.close();
});

async function nextFrame() {
  const [ws] = await once(server, 'connection');
  const [data] = await once(ws, 'message');
  ws.send(JSON.stringify({ status: 'connected' }));
  return { text: data.toString(), ...JSON.parse(data.toString()) };
}
function speech(t) {
  const stt = new OpenHelpProSTT('openhelp_sk_' + 'a'.repeat(43), 'system');
  stt.on('error', () => {});
  t.after(() => stt.stop());
  return stt;
}

test('document terms and pace are sent when the meeting starts', async t => {
  const stt = speech(t);
  stt.setContext('Names and technical terms: CAN bus, Contoso Devices, a term that is far too long.');
  stt.setEndpointPace('fast');
  const first = nextFrame();
  stt.start();
  const frame = await first;
  assert.deepEqual(frame.keyterms, ['CAN bus', 'Contoso Devices']);
  assert.equal(frame.silence, 0.45);
});

test('a change during the meeting reconnects once with the new settings; no change does nothing', async t => {
  const stt = speech(t);
  const first = nextFrame();
  stt.start();
  assert.deepEqual((await first).keyterms, []);
  await once(stt, 'connected');
  let connections = 0;
  const count = () => connections++;
  server.on('connection', count);
  t.after(() => server.off('connection', count));
  stt.setEndpointPace('balanced');
  stt.setContext('');
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(connections, 0);
  const second = nextFrame();
  stt.setContext('Names and technical terms: ROS 2.');
  stt.setEndpointPace('relaxed');
  const frame = await second;
  assert.deepEqual([frame.keyterms, frame.silence], [['ROS 2'], 1]);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(connections, 1);
});

test('the first message stays under the 2,048 bytes the v0.1.0 server accepts', async t => {
  const stt = speech(t);
  stt.setContext('Names and technical terms: ' + Array.from({ length: 50 }, (_, i) => '電池管理システム試験装置番号' + (10 + i)).join(', ') + '.');
  const first = nextFrame();
  stt.start();
  const frame = await first;
  assert.ok(Buffer.byteLength(frame.text) <= 2048, String(Buffer.byteLength(frame.text)));
  assert.ok(frame.keyterms.length > 20);
});
