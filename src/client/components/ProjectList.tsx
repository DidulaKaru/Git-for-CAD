import { CreateProjectSchema } from '@shared/schemas';
import {
  AlertTriangle,
  ArrowRight,
  Boxes,
  Clock,
  FolderGit2,
  Lock,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type * as React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api, ApiError, type ProjectSummary } from '@/lib/api';
import { formatRelativeTime } from '@/lib/utils';

interface ProjectListProps {
  onSelectProject: (slugOrId: string) => void;
}

function suggestSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function ProjectList({ onSelectProject }: ProjectListProps): React.JSX.Element {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listProjects();
      setProjects(res.projects);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to load projects.';
      setError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  function handleNameChange(value: string): void {
    setName(value);
    if (!slugEdited) {
      setSlug(suggestSlug(value));
    }
  }

  function resetModal(): void {
    setName('');
    setSlug('');
    setSlugEdited(false);
    setDescription('');
    setFormError(null);
  }

  async function handleCreateProject(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFormError(null);

    const parsed = CreateProjectSchema.safeParse({
      name: name.trim(),
      slug: slug.trim() || undefined,
      description: description.trim() || undefined,
    });

    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? 'Invalid project input.');
      return;
    }

    setCreating(true);
    try {
      const res = await api.createProject(parsed.data);
      toast.success(`Created project "${res.project.name}"`);
      setCreateOpen(false);
      resetModal();
      await loadProjects();
      onSelectProject(res.project.slug);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Could not create project.';
      setFormError(msg);
      toast.error(msg);
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 border-b border-zinc-800/80 pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-zinc-100">
            Engineering Assemblies &amp; Vaults
          </h1>
          <p className="mt-1 text-sm text-zinc-400">
            Select a hardware assembly to inspect part manifests, acquire check-out locks, or commit
            CAD/mesh revisions.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadProjects()}
            disabled={loading}
          >
            <RefreshCw className={loading ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
            Refresh
          </Button>
          <Button
            type="button"
            onClick={() => {
              resetModal();
              setCreateOpen(true);
            }}
          >
            <Plus className="h-4 w-4" />
            New Project
          </Button>
        </div>
      </div>

      {error && (
        <div className="flex items-center justify-between rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
          <span>{error}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => void loadProjects()}>
            Retry
          </Button>
        </div>
      )}

      {loading && projects.length === 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-44 animate-pulse rounded-lg border border-zinc-800/80 bg-zinc-900/40"
            />
          ))}
        </div>
      ) : projects.length === 0 ? (
        <Card className="border-dashed border-zinc-800 bg-zinc-900/30">
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400">
              <FolderGit2 className="h-5 w-5" />
            </div>
            <h2 className="text-base font-medium text-zinc-200">No PDM projects yet</h2>
            <p className="mt-1 max-w-sm text-sm text-zinc-400">
              Create your first assembly vault to track SolidWorks, STEP, and 3D printable STL/3MF
              revisions with content-addressable deduplication.
            </p>
            <Button
              type="button"
              className="mt-5"
              onClick={() => {
                resetModal();
                setCreateOpen(true);
              }}
            >
              <Plus className="h-4 w-4" />
              Create First Project
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((project) => {
            const partCount = project.partCount ?? 0;
            const activeLocks = project.activeLockCount ?? 0;
            const cadAheadCount = project.cadAheadCount ?? 0;

            return (
              <Card
                key={project.id}
                className="group flex flex-col justify-between border-zinc-800/80 bg-zinc-900/60 transition-colors hover:border-zinc-700 hover:bg-zinc-900/90"
              >
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <CardTitle className="truncate text-base group-hover:text-emerald-400 transition-colors">
                        {project.name}
                      </CardTitle>
                      <p className="mt-1 truncate font-mono text-xs text-zinc-500">
                        {project.slug}
                      </p>
                    </div>
                    <Badge
                      variant={project.latestVersionNumber > 0 ? 'synced' : 'empty'}
                      className="shrink-0 font-mono"
                    >
                      v{project.latestVersionNumber}
                    </Badge>
                  </div>
                  <CardDescription className="mt-2 line-clamp-2 min-h-[2.5rem] text-xs leading-relaxed">
                    {project.description || 'No assembly description provided.'}
                  </CardDescription>
                </CardHeader>

                <CardContent className="space-y-4">
                  <div className="grid grid-cols-2 gap-2 rounded-md border border-zinc-800/80 bg-zinc-950/60 p-2.5 text-xs">
                    <div className="flex items-center gap-1.5 text-zinc-300">
                      <Boxes className="h-3.5 w-3.5 text-zinc-500" />
                      <span className="font-mono">{partCount}</span>
                      <span className="text-zinc-500">{partCount === 1 ? 'part' : 'parts'}</span>
                    </div>
                    <div className="flex items-center gap-1.5 text-zinc-300">
                      <Lock
                        className={
                          activeLocks > 0
                            ? 'h-3.5 w-3.5 text-amber-400'
                            : 'h-3.5 w-3.5 text-zinc-500'
                        }
                      />
                      <span className="font-mono">{activeLocks}</span>
                      <span className="text-zinc-500">
                        {activeLocks === 1 ? 'lock' : 'locks'}
                      </span>
                    </div>
                  </div>

                  {cadAheadCount > 0 && (
                    <div className="flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-400">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {cadAheadCount} {cadAheadCount === 1 ? 'part has' : 'parts have'} outdated
                        mesh
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-between border-t border-zinc-800/80 pt-3">
                    <span className="inline-flex items-center gap-1 text-xs text-zinc-500">
                      <Clock className="h-3 w-3" />
                      {formatRelativeTime(project.updatedAt)}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      onClick={() => onSelectProject(project.slug)}
                    >
                      Open Vault
                      <ArrowRight className="h-3 w-3" />
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) resetModal();
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Create New Assembly Vault</DialogTitle>
            <DialogDescription>
              Initialize a new content-addressable PDM project for CAD &amp; printable mesh
              revisions.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateProject} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="project-name">Project Name</Label>
              <Input
                id="project-name"
                placeholder="Rover Drivetrain MK4"
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                required
                minLength={2}
                maxLength={80}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="project-slug">Vault Slug (lowercase kebab-case)</Label>
              <Input
                id="project-slug"
                className="font-mono text-xs"
                placeholder="rover-drivetrain-mk4"
                value={slug}
                onChange={(e) => {
                  setSlugEdited(true);
                  setSlug(e.target.value.toLowerCase());
                }}
                maxLength={60}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="project-desc">Description (optional)</Label>
              <textarea
                id="project-desc"
                rows={3}
                placeholder="4WD planetary gearboxes, CNC aluminum chassis plates, and PETG shrouds."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                maxLength={500}
                className="flex w-full rounded-md border border-zinc-800 bg-zinc-950/90 px-3 py-2 text-sm text-zinc-100 shadow-inner placeholder:text-zinc-500 focus-ring"
              />
            </div>

            {formError && (
              <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                {formError}
              </div>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateOpen(false)}
                disabled={creating}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={creating}>
                {creating ? 'Creating...' : 'Create Project'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
