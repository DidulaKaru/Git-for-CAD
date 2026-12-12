import type {
  CreateProjectInput,
  CreateSnapshotCommitInput,
  ManifestReadinessSummary,
  MeshDiffUrlsResponse,
  PartRevisionsResponse,
  PartState,
  PresignUploadRequest,
  PrintBlockReason,
  PrintExclusionReason,
  PrintPackResponse,
  SyncDeltaPlanRequest,
  SyncDeltaPlanResponse,
  SyncManifestResponse,
  SyncPresignPullRequest,
  SyncPresignPullResponse,
  UserRole,
} from '@shared/schemas';

const D1_BOOKMARK_HEADER = 'x-d1-bookmark';
const BOOKMARK_STORAGE_KEY = 'git_for_cad_d1_bookmark';

let latestBookmark: string | null = loadInitialBookmark();

function loadInitialBookmark(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(BOOKMARK_STORAGE_KEY);
  } catch {
    return null;
  }
}

function persistBookmark(bookmark: string | null): void {
  if (!bookmark) return;
  latestBookmark = bookmark;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(BOOKMARK_STORAGE_KEY, bookmark);
  } catch {
    // Ignore sessionStorage quota or privacy mode errors
  }
}

export function getD1Bookmark(): string | null {
  return latestBookmark;
}

export function clearD1Bookmark(): void {
  latestBookmark = null;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(BOOKMARK_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (latestBookmark) {
    headers.set(D1_BOOKMARK_HEADER, latestBookmark);
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
  });

  const nextBookmark = response.headers.get(D1_BOOKMARK_HEADER);
  if (nextBookmark) {
    persistBookmark(nextBookmark);
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const message =
      (typeof errObj?.error === 'string' && errObj.error) ||
      (typeof errObj?.message === 'string' && errObj.message) ||
      `Request failed (${response.status} ${response.statusText})`;
    throw new ApiError(message, response.status, parsed);
  }

  return parsed as T;
}

// --- API Response Types ---

export interface CurrentUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  image?: string | null;
}

export interface MeResponse {
  user: CurrentUser | null;
  r2Configured: boolean;
  githubOAuthEnabled: boolean;
}

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  latestSnapshotId: string | null;
  latestVersionNumber: number;
  partCount?: number;
  activeLockCount?: number;
  cadAheadCount?: number;
  createdAt: string | number;
  updatedAt: string | number;
}

export interface SnapshotSummary {
  id: string;
  versionNumber: number;
  message: string;
  authorId: string;
  authorName: string;
  createdAt: string | number;
}

export interface PartLockInfo {
  lockedById: string;
  lockedByName: string;
  lockedByEmail: string;
  lockedAt: string | number;
  note: string | null;
  lockVersion: number;
}

export interface PartDetail {
  id: string;
  partSlug: string;
  cadFilename: string | null;
  meshFilename: string | null;
  cadHash: string | null;
  cadVersion: number | null;
  cadSizeBytes: number | null;
  meshHash: string | null;
  meshVersion: number | null;
  meshSizeBytes: number | null;
  requiresMesh: boolean;
  isAssembly: boolean;
  state: PartState;
  printableInPack: boolean;
  blockReason?: PrintBlockReason | null;
  exclusionReason?: PrintExclusionReason | null;
  lock: PartLockInfo | null;
}

export interface ProjectDetailResponse {
  project: ProjectSummary;
  activeSnapshot: SnapshotSummary | null;
  snapshots: SnapshotSummary[];
  parts: PartDetail[];
  readiness?: ManifestReadinessSummary;
}

export interface PresignUploadItem {
  sha256: string;
  r2Key: string;
  alreadyExists: boolean;
  uploadUrl: string | null;
  headers: Record<string, string>;
}

export interface PresignUploadResponse {
  uploads: PresignUploadItem[];
}

export interface ConfirmBlobsResponse {
  confirmed: string[];
}

export interface PartDownloadResponse {
  downloadUrl: string;
  filename: string;
  sha256: string;
}

export interface CommitSnapshotResponse {
  commit: {
    snapshotId: string;
    versionNumber: number;
    updatedPartCount: number;
    totalManifestParts: number;
  };
}

// --- Typed API Client Methods ---

export const api = {
  getMe(): Promise<MeResponse> {
    return apiFetch<MeResponse>('/api/me');
  },

  listProjects(): Promise<{ projects: ProjectSummary[] }> {
    return apiFetch<{ projects: ProjectSummary[] }>('/api/projects');
  },

  createProject(input: CreateProjectInput): Promise<{ project: ProjectSummary }> {
    return apiFetch<{ project: ProjectSummary }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  getProject(projectIdOrSlug: string, snapshotId?: string): Promise<ProjectDetailResponse> {
    const query = snapshotId ? `?snapshotId=${encodeURIComponent(snapshotId)}` : '';
    return apiFetch<ProjectDetailResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}${query}`,
    );
  },

  toggleRequiresMesh(
    projectId: string,
    partId: string,
    requiresMesh: boolean,
  ): Promise<{ partId: string; requiresMesh: boolean }> {
    return apiFetch<{ partId: string; requiresMesh: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/parts/${encodeURIComponent(partId)}/requires-mesh`,
      {
        method: 'PATCH',
        body: JSON.stringify({ requiresMesh }),
      },
    );
  },

  acquireLocks(
    projectId: string,
    partIds: string[],
    note?: string,
  ): Promise<{ acquiredPartIds: string[] }> {
    return apiFetch<{ acquiredPartIds: string[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/locks/acquire`,
      {
        method: 'POST',
        body: JSON.stringify({ partIds, note }),
      },
    );
  },

  releaseLock(projectId: string, partId: string): Promise<{ releasedPartId: string }> {
    return apiFetch<{ releasedPartId: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/locks/release`,
      {
        method: 'POST',
        body: JSON.stringify({ partId }),
      },
    );
  },

  forceUnlock(
    projectId: string,
    partId: string,
    expectedLockVersion?: number,
  ): Promise<{ unlockedPartId: string }> {
    return apiFetch<{ unlockedPartId: string }>(
      `/api/projects/${encodeURIComponent(projectId)}/locks/force-unlock`,
      {
        method: 'POST',
        body: JSON.stringify({ partId, expectedLockVersion }),
      },
    );
  },

  presignUploads(input: PresignUploadRequest): Promise<PresignUploadResponse> {
    return apiFetch<PresignUploadResponse>('/api/blobs/presign-upload', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  confirmBlobs(hashes: string[]): Promise<ConfirmBlobsResponse> {
    return apiFetch<ConfirmBlobsResponse>('/api/blobs/confirm', {
      method: 'POST',
      body: JSON.stringify({ hashes }),
    });
  },

  getPartDownloadUrl(
    projectId: string,
    partId: string,
    slot: 'cad' | 'mesh',
    snapshotId?: string,
  ): Promise<PartDownloadResponse> {
    const query = snapshotId ? `?snapshotId=${encodeURIComponent(snapshotId)}` : '';
    return apiFetch<PartDownloadResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/parts/${encodeURIComponent(partId)}/download/${slot}${query}`,
    );
  },

  getPrintPack(
    projectIdOrSlug: string,
    options?: { snapshotId?: string; strict?: boolean },
  ): Promise<PrintPackResponse> {
    const params = new URLSearchParams();
    if (options?.snapshotId) {
      params.set('snapshotId', options.snapshotId);
    }
    if (options?.strict !== undefined) {
      params.set('strict', options.strict ? 'true' : 'false');
    }
    const qs = params.toString();
    const query = qs ? `?${qs}` : '';
    return apiFetch<PrintPackResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}/print-pack${query}`,
    );
  },

  getPartRevisions(
    projectIdOrSlug: string,
    partId: string,
    signal?: AbortSignal,
  ): Promise<PartRevisionsResponse> {
    return apiFetch<PartRevisionsResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}/parts/${encodeURIComponent(partId)}/revisions`,
      signal ? { signal } : undefined,
    );
  },

  getPartMeshDiffUrls(
    projectIdOrSlug: string,
    partId: string,
    baseSnapshotId: string,
    targetSnapshotId: string,
    signal?: AbortSignal,
  ): Promise<MeshDiffUrlsResponse> {
    return apiFetch<MeshDiffUrlsResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}/parts/${encodeURIComponent(partId)}/mesh-diff?baseSnapshotId=${encodeURIComponent(baseSnapshotId)}&targetSnapshotId=${encodeURIComponent(targetSnapshotId)}`,
      signal ? { signal } : undefined,
    );
  },

  commitSnapshot(
    projectId: string,
    input: CreateSnapshotCommitInput,
  ): Promise<CommitSnapshotResponse> {
    return apiFetch<CommitSnapshotResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/commits`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },

  getSyncManifest(
    projectIdOrSlug: string,
    snapshotId?: string,
  ): Promise<SyncManifestResponse> {
    const query = snapshotId ? `?snapshotId=${encodeURIComponent(snapshotId)}` : '';
    return apiFetch<SyncManifestResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}/sync/manifest${query}`,
    );
  },

  computeSyncDeltaPlan(
    projectIdOrSlug: string,
    input: SyncDeltaPlanRequest,
  ): Promise<SyncDeltaPlanResponse> {
    return apiFetch<SyncDeltaPlanResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}/sync/delta-plan`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },

  presignSyncPull(
    projectIdOrSlug: string,
    input: SyncPresignPullRequest = {},
  ): Promise<SyncPresignPullResponse> {
    return apiFetch<SyncPresignPullResponse>(
      `/api/projects/${encodeURIComponent(projectIdOrSlug)}/sync/presign-pull`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  },
};
