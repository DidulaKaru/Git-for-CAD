import { HardDrive, Layers, LogOut, Shield } from 'lucide-react';
import type * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Toaster, toast } from 'sonner';
import { AuthScreen } from '@/components/AuthScreen';
import { ProjectList } from '@/components/ProjectList';
import { ProjectView } from '@/components/ProjectView';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { api, clearD1Bookmark, type MeResponse } from '@/lib/api';
import { authClient } from '@/lib/auth-client';

function readProjectFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.hash.match(/^#\/projects\/(.+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function App(): React.JSX.Element {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [activeProjectSlug, setActiveProjectSlug] = useState<string | null>(() =>
    readProjectFromHash(),
  );
  const [signingOut, setSigningOut] = useState(false);

  const refreshMe = useCallback(async () => {
    try {
      const res = await api.getMe();
      setMe(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect to Git-for-CAD API.';
      toast.error(msg);
      setMe({ user: null, r2Configured: false, githubOAuthEnabled: false });
    } finally {
      setLoadingAuth(false);
    }
  }, []);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  useEffect(() => {
    function handleHashChange(): void {
      setActiveProjectSlug(readProjectFromHash());
    }
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  function navigateToProject(slugOrId: string): void {
    window.location.hash = `#/projects/${encodeURIComponent(slugOrId)}`;
    setActiveProjectSlug(slugOrId);
  }

  function navigateHome(): void {
    if (window.location.hash) {
      window.location.hash = '';
    }
    setActiveProjectSlug(null);
  }

  async function handleSignOut(): Promise<void> {
    setSigningOut(true);
    try {
      await authClient.signOut();
      clearD1Bookmark();
      setActiveProjectSlug(null);
      if (window.location.hash) {
        window.location.hash = '';
      }
      await refreshMe();
      toast.success('Signed out');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sign out failed.';
      toast.error(msg);
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="min-h-screen bg-zinc-950 text-zinc-100">
        {loadingAuth ? (
          <div className="flex min-h-screen flex-col items-center justify-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
              <Layers className="h-5 w-5 animate-pulse" />
            </div>
            <p className="font-mono text-xs text-zinc-400">Connecting to Git-for-CAD Vault...</p>
          </div>
        ) : !me?.user ? (
          <AuthScreen
            githubOAuthEnabled={Boolean(me?.githubOAuthEnabled)}
            onAuthenticated={refreshMe}
          />
        ) : (
          <div className="flex min-h-screen flex-col">
            <header className="sticky top-0 z-40 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur-md">
              <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={navigateHome}
                    className="flex items-center gap-2.5 text-left focus-ring rounded-md px-1 py-0.5 cursor-pointer"
                  >
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
                      <Layers className="h-4 w-4" />
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold tracking-tight text-zinc-100">
                        Git-for-CAD
                      </span>
                      <span className="hidden rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400 sm:inline">
                        VAULT
                      </span>
                    </div>
                  </button>

                  {me.r2Configured ? (
                    <Badge variant="synced" className="hidden font-mono text-[11px] md:inline-flex">
                      <HardDrive className="h-3 w-3" />
                      R2 Connected
                    </Badge>
                  ) : (
                    <Badge variant="cadAhead" className="hidden font-mono text-[11px] md:inline-flex">
                      <HardDrive className="h-3 w-3" />
                      R2 Unconfigured
                    </Badge>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  <div className="hidden text-right sm:block">
                    <p className="text-xs font-medium leading-none text-zinc-200">
                      {me.user.name}
                    </p>
                    <p className="mt-0.5 font-mono text-[11px] text-zinc-500">
                      {me.user.email}
                    </p>
                  </div>

                  <Badge
                    variant={me.user.role === 'admin' ? 'meshOnly' : 'outline'}
                    className="font-mono text-[11px]"
                  >
                    <Shield className="h-3 w-3" />
                    {me.user.role}
                  </Badge>

                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={signingOut}
                    onClick={() => void handleSignOut()}
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">
                      {signingOut ? 'Signing out...' : 'Sign Out'}
                    </span>
                  </Button>
                </div>
              </div>
            </header>

            <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">
              {activeProjectSlug ? (
                <ProjectView
                  projectIdOrSlug={activeProjectSlug}
                  currentUser={me.user}
                  r2Configured={me.r2Configured}
                  onBack={navigateHome}
                />
              ) : (
                <ProjectList onSelectProject={navigateToProject} />
              )}
            </main>
          </div>
        )}
      </div>

      <Toaster theme="dark" richColors position="bottom-right" />
    </TooltipProvider>
  );
}

export default App;
