/**
 * Public tunnel for the API (Twilio webhooks + media stream + Swagger), via ngrok.
 *
 *   npm run tunnel
 *
 * Reads NGROK_AUTHTOKEN (required) and NGROK_DOMAIN (optional, your free static ngrok domain) from .env,
 * starts `ngrok http <PORT>`, and writes the public https URL into PUBLIC_BASE_URL in .env.
 * Restart the API (and worker) after the URL changes: they read PUBLIC_BASE_URL at start.
 * With NGROK_DOMAIN set the URL never changes, so that restart is needed only once.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ENV_FILE = resolve(process.cwd(), '.env');
const token = process.env.NGROK_AUTHTOKEN?.trim();
const domain = process.env.NGROK_DOMAIN?.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
const port = process.env.PORT?.trim() || '3000';
const INSPECT = 'http://127.0.0.1:4040/api/tunnels';

if (!token) {
  console.error('NGROK_AUTHTOKEN is empty in .env. Copy it from https://dashboard.ngrok.com/get-started/your-authtoken');
  process.exit(1);
}

const args = ['http', port, '--log', 'stdout', '--log-level', 'warn'];
if (domain) args.push('--url', `https://${domain}`);

// The token goes to ngrok through its environment, never on the command line (visible in `ps`).
const child = spawn('ngrok', args, { env: { ...process.env, NGROK_AUTHTOKEN: token }, stdio: ['ignore', 'inherit', 'inherit'] });
child.on('error', (e) => { console.error(`Could not start ngrok: ${e.message}. Install it with: brew install ngrok`); process.exit(1); });
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));

async function publicUrl(): Promise<string> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(INSPECT);
      const body = (await res.json()) as { tunnels: { public_url: string }[] };
      const url = body.tunnels.map((t) => t.public_url).find((u) => u.startsWith('https://'));
      if (url) return url;
    } catch { /* ngrok not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('ngrok did not report a public URL within 30s (check the messages above)');
}

function setPublicBaseUrl(url: string): boolean {
  const text = readFileSync(ENV_FILE, 'utf8');
  const line = `PUBLIC_BASE_URL=${url}`;
  if (new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(text)) return false;
  const next = /^PUBLIC_BASE_URL=.*$/m.test(text) ? text.replace(/^PUBLIC_BASE_URL=.*$/m, line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
  writeFileSync(ENV_FILE, next);
  return true;
}

try {
  const url = await publicUrl();
  const changed = setPublicBaseUrl(url);
  console.log(`\nTunnel up: ${url}`);
  console.log(`Swagger:   ${url}/docs`);
  console.log(changed
    ? 'PUBLIC_BASE_URL updated in .env. Restart the API and the worker so they use it.'
    : 'PUBLIC_BASE_URL already matches. Nothing to restart.');
  if (!domain) console.log('Tip: set NGROK_DOMAIN to your free static ngrok domain so this URL stays the same on every start.');
  console.log('Press Ctrl+C to stop the tunnel.\n');
} catch (e) {
  console.error((e as Error).message);
  child.kill('SIGTERM');
}
