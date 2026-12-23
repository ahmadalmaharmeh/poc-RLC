/**
 * Verifies AWS credentials, model access and the Nova Sonic event protocol WITHOUT Twilio:
 * opens a session, sends 1.5 s of silence plus a text kick-off, and prints what comes back.
 * Usage: AWS_REGION=us-east-1 npm run smoke:nova
 */
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { NodeHttp2Handler } from '@smithy/node-http-handler';
import { NovaSonicSession } from '../src/modules/nova/nova-session.js';
import { NOVA_TOOLS } from '../src/modules/nova/tools.js';
import { createLogger } from '../src/shared/logger.js';

const logger = createLogger(process.env.LOG_LEVEL ?? 'info', 'production');
const client = new BedrockRuntimeClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  requestHandler: new NodeHttp2Handler({ requestTimeout: 300_000, sessionTimeout: 300_000 }),
});

let audioBytes = 0;
const done = new Promise<void>((resolve) => {
  const session = new NovaSonicSession(
    client,
    {
      modelId: process.env.NOVA_MODEL_ID ?? 'amazon.nova-2-sonic-v1:0',
      inputSampleRate: 16000,
      outputSampleRate: 24000,
      voiceId: process.env.NOVA_VOICE_ID ?? 'matthew',
    },
    {
      onSessionId: (id) => console.log('session', id),
      onAudio: (pcm) => (audioBytes += pcm.length),
      onText: (t) => console.log(`[${t.role}/${t.stage}] ${t.text}`),
      onToolUse: (t) => console.log('tool use', t),
      onInterrupted: () => console.log('interrupted'),
      onAssistantTurnEnd: () => {
        console.log(`assistant turn ended, received ${audioBytes} audio bytes`);
        setTimeout(() => void session.close(), 4000); // keep the stream open: FINAL transcripts arrive after the audio
      },
      onError: (e) => console.error('ERROR', e.message),
      onClose: () => resolve(),
    },
    logger,
  );
  void (async () => {
    await session.start({ systemPrompt: 'You are a friendly assistant. Greet the user in one short sentence.', tools: NOVA_TOOLS });
    session.sendUserText('[system: the call just connected. Say hello.]');
    for (let i = 0; i < 75; i++) session.sendAudio(Buffer.alloc(640)); // 75 x 20 ms of silence @16 kHz
  })();
  setTimeout(() => void session.close(), 30_000);
});
await done;
