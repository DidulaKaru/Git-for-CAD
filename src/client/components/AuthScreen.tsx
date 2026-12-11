import { Github, Layers, Lock, ShieldCheck } from 'lucide-react';
import type * as React from 'react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { authClient } from '@/lib/auth-client';

interface AuthScreenProps {
  githubOAuthEnabled: boolean;
  onAuthenticated: () => Promise<void> | void;
}

export function AuthScreen({
  githubOAuthEnabled,
  onAuthenticated,
}: AuthScreenProps): React.JSX.Element {
  const [tab, setTab] = useState<'signin' | 'signup'>('signin');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [githubPending, setGithubPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleSignIn(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);
    try {
      const result = await authClient.signIn.email({
        email: email.trim(),
        password,
      });
      if (result.error) {
        const msg = result.error.message || 'Invalid email or password.';
        setErrorMessage(msg);
        toast.error(msg);
        return;
      }
      toast.success('Signed in to PDM Vault');
      await onAuthenticated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to sign in.';
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignUp(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorMessage(null);

    if (name.trim().length < 2) {
      setErrorMessage('Full name must be at least 2 characters.');
      return;
    }
    if (password.length < 8) {
      setErrorMessage('Password must be at least 8 characters.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await authClient.signUp.email({
        name: name.trim(),
        email: email.trim(),
        password,
      });
      if (result.error) {
        const msg = result.error.message || 'Could not create account.';
        setErrorMessage(msg);
        toast.error(msg);
        return;
      }
      toast.success('Account created — welcome to Git-for-CAD');
      await onAuthenticated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to create account.';
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGitHubSignIn(): Promise<void> {
    setErrorMessage(null);
    setGithubPending(true);
    try {
      const result = await authClient.signIn.social({
        provider: 'github',
        callbackURL: '/',
      });
      if (result?.error) {
        const msg = result.error.message || 'GitHub OAuth failed.';
        setErrorMessage(msg);
        toast.error(msg);
        setGithubPending(false);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'GitHub sign-in failed.';
      setErrorMessage(msg);
      toast.error(msg);
      setGithubPending(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-zinc-950 px-4 py-12">
      <div className="mb-8 flex flex-col items-center text-center">
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400 shadow-lg shadow-emerald-950/30">
          <Layers className="h-6 w-6" />
        </div>
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-bold tracking-tight text-zinc-100">Git-for-CAD</h1>
          <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-emerald-400">
            PDM VAULT
          </span>
        </div>
        <p className="mt-2 max-w-md text-sm text-zinc-400">
          Content-addressable version control for SolidWorks, STEP, and 3D printing workflows.
        </p>
      </div>

      <Card className="w-full max-w-md border-zinc-800/80 bg-zinc-900/60">
        <CardHeader className="pb-4">
          <CardTitle className="text-lg">Engineering Vault Access</CardTitle>
          <CardDescription>
            Sign in to check out parts, commit atomic revisions, and verify printable meshes.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Tabs
            value={tab}
            onValueChange={(value) => {
              setTab(value as 'signin' | 'signup');
              setErrorMessage(null);
            }}
          >
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="signin">Sign In</TabsTrigger>
              <TabsTrigger value="signup">Create Account</TabsTrigger>
            </TabsList>

            <TabsContent value="signin">
              <form onSubmit={handleSignIn} className="space-y-3.5">
                <div className="space-y-1.5">
                  <Label htmlFor="signin-email">Work Email</Label>
                  <Input
                    id="signin-email"
                    type="email"
                    autoComplete="email"
                    placeholder="engineer@company.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="signin-password">Password</Label>
                  <Input
                    id="signin-password"
                    type="password"
                    autoComplete="current-password"
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>

                {errorMessage && (
                  <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                    {errorMessage}
                  </div>
                )}

                <Button type="submit" className="w-full" disabled={submitting || githubPending}>
                  {submitting ? 'Authenticating...' : 'Sign In to Vault'}
                </Button>
              </form>
            </TabsContent>

            <TabsContent value="signup">
              <form onSubmit={handleSignUp} className="space-y-3.5">
                <div className="space-y-1.5">
                  <Label htmlFor="signup-name">Engineer Name</Label>
                  <Input
                    id="signup-name"
                    type="text"
                    autoComplete="name"
                    placeholder="Alex Rivera"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="signup-email">Work Email</Label>
                  <Input
                    id="signup-email"
                    type="email"
                    autoComplete="email"
                    placeholder="alex@robotics.io"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="signup-password">Password (min 8 chars)</Label>
                  <Input
                    id="signup-password"
                    type="password"
                    autoComplete="new-password"
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={8}
                  />
                </div>

                {errorMessage && (
                  <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                    {errorMessage}
                  </div>
                )}

                <Button type="submit" className="w-full" disabled={submitting || githubPending}>
                  {submitting ? 'Creating Account...' : 'Create Vault Account'}
                </Button>
              </form>
            </TabsContent>
          </Tabs>

          {githubOAuthEnabled && (
            <>
              <div className="relative py-1">
                <div className="absolute inset-0 flex items-center">
                  <span className="w-full border-t border-zinc-800" />
                </div>
                <div className="relative flex justify-center text-xs uppercase">
                  <span className="bg-zinc-900 px-2 text-zinc-500">Or continue with</span>
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={handleGitHubSignIn}
                disabled={submitting || githubPending}
              >
                <Github className="h-4 w-4" />
                {githubPending ? 'Redirecting to GitHub...' : 'Continue with GitHub'}
              </Button>
            </>
          )}

          <div className="flex items-center justify-between border-t border-zinc-800/80 pt-3 text-[11px] text-zinc-500">
            <span className="inline-flex items-center gap-1">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-500/80" />
              SHA-256 Deduplicated Blobs
            </span>
            <span className="inline-flex items-center gap-1">
              <Lock className="h-3.5 w-3.5 text-zinc-500" />
              Non-Expiring Part Locks
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
