/**
 * Fake-Twilio end-to-end test of the REAL-TIME path (no phone line, no Twilio PSTN).
 *
 * It behaves like Twilio: posts signed status webhooks, opens the media websocket with the signed stream token,
 * streams 8 kHz μ-law frames in real time (macOS `say` generates the customer's speech), echoes `mark`s, and records
 * what the assistant says to a WAV file. The server side (webhooks, media gateway, Nova Sonic, tools, transcript,
 * finalizer) is the real code. Run the API first:  npm run dev:api
 *
 * Usage: npm run simulate:call            (then: npm run show:call)
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createPool } from '../src/db/pool.js';
import { mulawDecode, mulawEncode } from '../src/modules/media/audio/mulaw.js';
import { signStreamToken } from '../src/modules/telephony/stream-token.js';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required (set it in .env)`);
  return v;
};
const LOCAL = process.env.SIM_TARGET ?? `http://localhost:${process.env.PORT ?? 3000}`;
const PUBLIC = env('PUBLIC_BASE_URL').replace(/\/$/, '');
const UTTERANCES = (process.env.SIM_SAY ?? 'Yes, this is Sam.|My monthly income is now eighteen hundred.|It is from my job. I am employed.|Yes, I can provide my salary certificate.|No, that is all. Thank you, goodbye.').split('|');
const MAX_SECONDS = 150;
const FRAME_MS = 20;

// ---- 1. Create the call session exactly like the dispatcher does (queue item -> call_sessions), with a fake Twilio SID.
const pool = createPool(env('DATABASE_URL'), 2);
const item = (await pool.query<{ id: string; lead_id: string; attempts: number }>(
  `SELECT id, lead_id, attempts FROM call_queue_items ORDER BY created_at DESC LIMIT 1`,
)).rows[0];
if (!item) throw new Error('No queue item found. Run: SEED_PHONES=+1... npm run seed');
await pool.query(`UPDATE call_queue_items SET status = 'calling', attempts = attempts + 1, locked_by = NULL, locked_until = NULL WHERE id = $1`, [item.id]);
const callSid = `CA${randomBytes(16).toString('hex')}`;
const streamSid = `MZ${randomBytes(16).toString('hex')}`;
const callSessionId = (await pool.query<{ id: string }>(
  `INSERT INTO call_sessions (queue_item_id, lead_id, attempt_number, twilio_call_sid) VALUES ($1, $2, $3, $4) RETURNING id`,
  [item.id, item.lead_id, item.attempts + 1, callSid],
)).rows[0]!.id;
console.log(`session ${callSessionId}  (fake call ${callSid})`);

// ---- 2. Signed Twilio-style status webhook (exercises the real signature validation).
async function status(callStatus: string, seq: number, extra: Record<string, string> = {}) {
  const urlPath = `/twilio/status?callSessionId=${callSessionId}`;
  const params: Record<string, string> = { CallSid: callSid, CallStatus: callStatus, SequenceNumber: String(seq), ...extra };
  const signature = twilio.getExpectedTwilioSignature(env('TWILIO_AUTH_TOKEN'), `${PUBLIC}${urlPath}`, params);
  const res = await fetch(`${LOCAL}${urlPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature },
    body: new URLSearchParams(params),
  });
  console.log(`webhook status=${callStatus} -> HTTP ${res.status}`);
  if (res.status !== 200) throw new Error(`status webhook rejected (${res.status}); is the API running and PUBLIC_BASE_URL correct?`);
}

// ---- 3. Customer speech: macOS `say` -> 8 kHz PCM16 -> μ-law 160-byte frames.
const dir = mkdtempSync(path.join(tmpdir(), 'rlc-sim-'));
function speechFrames(text: string, i: number): Buffer[] {
  const aiff = path.join(dir, `u${i}.aiff`);
  const wav = path.join(dir, `u${i}.wav`);
  execFileSync('say', ['-v', process.env.SIM_VOICE ?? 'Samantha', '-o', aiff, text]);
  execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@8000', '-c', '1', aiff, wav]);
  const buf = readFileSync(wav);
  let off = 12;
  while (off < buf.length - 8 && buf.toString('ascii', off, off + 4) !== 'data') off += 8 + buf.readUInt32LE(off + 4);
  const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + off + 8, buf.byteOffset + buf.length - ((buf.length - off - 8) % 2)));
  const mu = Buffer.from(mulawEncode(pcm));
  const frames: Buffer[] = [];
  for (let p = 0; p < mu.length; p += 160) frames.push(Buffer.concat([mu.subarray(p, p + 160), Buffer.alloc(Math.max(0, p + 160 - mu.length), 0xff)]));
  return frames;
}
const SILENCE = Buffer.alloc(160, 0xff);

// ---- 4. Run the call.
await status('initiated', 1);
await status('ringing', 2);
await status('in-progress', 3);

const token = signStreamToken(env('STREAM_TOKEN_SECRET'), callSessionId);
const ws = new WebSocket(`${LOCAL.replace(/^http/, 'ws')}/twilio/media`);
const outbound: Buffer[] = []; // frames waiting to be sent to the server (customer side)
const heard: Buffer[] = []; // μ-law frames the assistant sent us
let playUntil = 0; // when the assistant's audio would finish playing on a real phone (Nova streams faster than real time)
let assistantSpokeSinceUser = false;
let turn = 0;
let goodbye = false;
let transferred = false;
let lastSpeechSentAt = 0;
const started = Date.now();

const closed = new Promise<void>((resolve) => ws.on('close', () => resolve()));
await new Promise<void>((resolve, reject) => {
  ws.on('open', resolve);
  ws.on('error', reject);
});
ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' }));
ws.send(JSON.stringify({ event: 'start', start: { streamSid, callSid, customParameters: { callSessionId, token } } }));

ws.on('message', (data: Buffer) => {
  const m = JSON.parse(data.toString()) as { event: string; media?: { payload: string }; mark?: { name: string } };
  if (m.event === 'media' && m.media) {
    const frame = Buffer.from(m.media.payload, 'base64');
    heard.push(frame);
    playUntil = Math.max(playUntil, Date.now()) + (frame.length / 8000) * 1000;
    assistantSpokeSinceUser = true;
  } else if (m.event === 'clear') {
    console.log('  (server sent clear: barge-in)');
    playUntil = Date.now(); // queued assistant audio is discarded
  } else if (m.event === 'mark' && m.mark) {
    // Like Twilio: the mark is echoed only once all audio sent before it has finished playing.
    const name = m.mark.name;
    setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event: 'mark', streamSid, mark: { name } }));
      if (name === 'goodbye') goodbye = true;
      if (name === 'transfer') transferred = true; // Twilio would now bridge the call to the buyer and end our stream
    }, Math.max(0, playUntil - Date.now()));
  }
});

// Real-time 20 ms pump: speech if queued, otherwise silence (Twilio streams continuously).
const pump = setInterval(() => {
  if (ws.readyState !== WebSocket.OPEN) return;
  const frame = outbound.shift() ?? SILENCE;
  if (frame !== SILENCE) lastSpeechSentAt = Date.now();
  ws.send(JSON.stringify({ event: 'media', streamSid, media: { track: 'inbound', payload: frame.toString('base64'), chunk: '0', timestamp: '0' } }));
}, FRAME_MS);

// Conversation driver: speak when the assistant has finished (1.5 s of quiet after it spoke).
const driver = setInterval(() => {
  const quiet = Date.now() > playUntil + 1200; // assistant finished playing, plus a natural pause
  if (assistantSpokeSinceUser && quiet && outbound.length === 0 && turn < UTTERANCES.length) {
    const text = UTTERANCES[turn]!;
    console.log(`customer> ${text}`);
    outbound.push(...speechFrames(text, turn));
    turn++;
    assistantSpokeSinceUser = false;
  }
  const scriptDone = turn >= UTTERANCES.length && assistantSpokeSinceUser === false && Date.now() > Math.max(playUntil, lastSpeechSentAt) + 15000;
  if (transferred) {
    console.log('server requested a live transfer: bridging to the buyer (stream ends)');
    clearInterval(driver);
    setTimeout(() => { ws.send(JSON.stringify({ event: 'stop', streamSid })); ws.close(); }, 1500);
    return;
  }
  if (goodbye || scriptDone || (Date.now() - started) / 1000 > MAX_SECONDS) {
    if (!goodbye) console.log(scriptDone ? 'script finished and the assistant did not hang up: ending from the customer side' : 'timeout: ending call from the customer side');
    clearInterval(driver);
    setTimeout(() => ws.close(), goodbye ? 1500 : 0); // the server normally hangs up itself after the goodbye mark
  }
}, 200);

await closed;
clearInterval(pump);
clearInterval(driver);
await status('completed', 4, { CallDuration: String(Math.round((Date.now() - started) / 1000)) });

// ---- 5. Save what the assistant said, and summarise.
const mu = Buffer.concat(heard);
const pcm = mulawDecode(mu);
const wav = Buffer.alloc(44 + pcm.length * 2);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.length * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(pcm.length * 2, 40);
Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(wav, 44);
mkdirSync('.sim', { recursive: true });
writeFileSync('.sim/assistant.wav', wav);
console.log(`\ncall ended. assistant audio: ${(pcm.length / 8000).toFixed(1)} s -> .sim/assistant.wav   (afplay .sim/assistant.wav)`);
console.log(`customer turns spoken: ${turn}/${UTTERANCES.length}, server-initiated goodbye: ${goodbye}, live transfer: ${transferred}`);
await new Promise((r) => setTimeout(r, 2500)); // let the server finalize
console.log(`session id: ${callSessionId}`);
await pool.end();
process.exit(0);
