import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/**
 * Optionally hydrate process.env from a JSON secret in AWS Secrets Manager.
 * Existing env vars win, so local overrides keep working. No-op when SECRETS_MANAGER_SECRET_ID is unset.
 */
export async function hydrateEnvFromSecretsManager(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const secretId = env.SECRETS_MANAGER_SECRET_ID;
  if (!secretId) return;
  const client = new SecretsManagerClient({ region: env.AWS_REGION });
  const res = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!res.SecretString) throw new Error(`Secret ${secretId} has no SecretString`);
  const values = JSON.parse(res.SecretString) as Record<string, unknown>;
  for (const [k, v] of Object.entries(values)) {
    if (env[k] === undefined && typeof v === 'string') env[k] = v;
  }
}
