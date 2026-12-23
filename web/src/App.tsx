import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { Toaster } from 'sonner';
import { apiKey, AUTH_LOST, checkKey, localPrefillKey } from './api/client';
import { AppShell } from './components/layout/AppShell';
import { Spinner } from './components/ui/primitives';
import { AgentProfilesPage } from './features/agents/AgentProfilesPage';
import { SignIn } from './features/auth/SignIn';
import { CampaignCreatePage } from './features/campaigns/CampaignCreatePage';
import { CampaignDetailPage } from './features/campaigns/CampaignDetailPage';
import { CampaignsPage } from './features/campaigns/CampaignsPage';
import { useThemeVersion } from './lib/theme';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: (n, err) => n < 2 && !(err as { status?: number }).status, refetchOnWindowFocus: true, staleTime: 5_000 },
  },
});

type Auth = 'checking' | 'signed-in' | 'signed-out';

export function App() {
  const [auth, setAuth] = useState<Auth>('checking');
  const themeVersion = useThemeVersion();
  const dark = themeVersion.startsWith('dark') || (!themeVersion.startsWith('light') && themeVersion.endsWith('true'));

  useEffect(() => {
    void (async () => {
      const stored = apiKey.get();
      if (stored && (await checkKey(stored).catch(() => false))) return setAuth('signed-in');
      // On this machine the server can hand over its key (never through a tunnel/proxy).
      const local = await localPrefillKey();
      if (local && (await checkKey(local).catch(() => false))) {
        apiKey.set(local);
        return setAuth('signed-in');
      }
      setAuth('signed-out');
    })();
    const lost = () => {
      apiKey.clear();
      setAuth('signed-out');
    };
    window.addEventListener(AUTH_LOST, lost);
    return () => window.removeEventListener(AUTH_LOST, lost);
  }, []);

  if (auth === 'checking') return <div className="flex h-full items-center justify-center"><Spinner /></div>;
  if (auth === 'signed-out') {
    return (
      <SignIn
        onSignedIn={(k) => {
          apiKey.set(k);
          setAuth('signed-in');
        }}
      />
    );
  }

  const signOut = () => {
    apiKey.clear();
    queryClient.clear();
    setAuth('signed-out');
  };
  return (
    <QueryClientProvider client={queryClient}>
      <SignedIn onSignOut={signOut} />
      <Toaster position="bottom-right" theme={dark ? 'dark' : 'light'} richColors closeButton />
    </QueryClientProvider>
  );
}

/** The router is created once per sign-in (never per render). */
function SignedIn({ onSignOut }: { onSignOut: () => void }) {
  const signOut = useRef(onSignOut);
  signOut.current = onSignOut;
  const router = useMemo(
    () =>
      createBrowserRouter(
        [
          {
            element: <AppShell onSignOut={() => signOut.current()} />,
            children: [
              { index: true, element: <Navigate to="/campaigns" replace /> },
              { path: 'campaigns', element: <CampaignsPage /> },
              { path: 'campaigns/new', element: <CampaignCreatePage /> },
              { path: 'campaigns/:id', element: <CampaignDetailPage /> },
              { path: 'agents', element: <AgentProfilesPage /> },
              { path: '*', element: <Navigate to="/campaigns" replace /> },
            ],
          },
        ],
        { basename: '/app' },
      ),
    [],
  );
  return <RouterProvider router={router} />;
}
