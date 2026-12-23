import { KeyRound, PhoneCall } from 'lucide-react';
import { useState } from 'react';
import { checkKey } from '@/api/client';
import { Button, Field, Input } from '@/components/ui/primitives';

/** The ops API is protected by ADMIN_API_KEY; the key lives only in this tab's session storage. */
export function SignIn({ onSignedIn }: { onSignedIn: (key: string) => void }) {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (await checkKey(key.trim())) onSignedIn(key.trim());
      else setError('That key was not accepted by the API.');
    } catch {
      setError('Cannot reach the API. Is it running?');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="animate-in w-full max-w-sm">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-xl bg-accent text-white"><PhoneCall className="size-5" /></div>
          <div>
            <h1 className="text-lg font-semibold">SeveralBrands</h1>
            <p className="text-[13px] text-ink-3">Campaigns, agents and reports</p>
          </div>
        </div>
        <form
          className="space-y-4 rounded-2xl border border-line bg-surface p-6 shadow-card"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Admin API key" hint="The ADMIN_API_KEY from the server's .env. Kept only for this browser tab." error={error}>
            <Input type="password" autoFocus autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste your key" />
          </Field>
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!key.trim()} icon={<KeyRound className="size-4" />}>
            Sign in
          </Button>
        </form>
      </div>
    </div>
  );
}
