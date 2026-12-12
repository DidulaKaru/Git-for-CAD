import * as THREE from 'three';
import { AVERAGE, MeshBVH } from 'three-mesh-bvh';
import { buildTargetHeatmapColors, computeGeometricDiff } from './diff-engine';
import type {
  DiffBvhBufferGeometry,
  DiffPipelineStage,
  DiffSceneResources,
  DiffWorkerRequest,
  DiffWorkerResponse,
  GeometricDiffResult,
  TargetHeatmapRecolorResult,
} from './diff-types';

export interface RunMeshDiffOptions {
  baselineUrl: string;
  baselineFilename: string;
  targetUrl: string;
  targetFilename: string;
  toleranceMm?: number;
  maxHeatmapDistanceMm?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onStage?: (stage: DiffPipelineStage) => void;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('Geometric mesh diff was aborted.', 'AbortError');
}

async function fetchDirectMeshBuffer(
  url: string,
  filename: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetchImpl(url, {
    method: 'GET',
    signal,
  });

  if (!response.ok) {
    throw new Error(
      `Failed to download mesh "${filename}" from R2 (${response.status} ${response.statusText}).`,
    );
  }

  return response.arrayBuffer();
}

function nextDiffRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `diff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Streams `baselineUrl` and `targetUrl` in parallel directly from Cloudflare R2 presigned URLs
 * (Rule 2: never proxying binaries through Hono), then runs the BVH signed-distance diff inside
 * a Dedicated Web Worker (with seamless direct fallback in headless Node/Vitest environments).
 */
export async function runMeshDiffInWorker(
  options: RunMeshDiffOptions,
): Promise<GeometricDiffResult> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  options.onStage?.('fetching');

  const [baselineBuffer, targetBuffer] = await Promise.all([
    fetchDirectMeshBuffer(options.baselineUrl, options.baselineFilename, fetchImpl, options.signal),
    fetchDirectMeshBuffer(options.targetUrl, options.targetFilename, fetchImpl, options.signal),
  ]);

  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }

  if (typeof Worker === 'undefined') {
    return computeGeometricDiff({
      baselineBuffer,
      baselineFilename: options.baselineFilename,
      targetBuffer,
      targetFilename: options.targetFilename,
      toleranceMm: options.toleranceMm,
      maxHeatmapDistanceMm: options.maxHeatmapDistanceMm,
      onStage: options.onStage,
    });
  }

  const worker = new Worker(new URL('../workers/diff.worker.ts', import.meta.url), {
    type: 'module',
  });
  const requestId = nextDiffRequestId();

  return new Promise<GeometricDiffResult>((resolve, reject) => {
    let settled = false;

    const handleAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(options.signal));
    };

    const cleanup = (): void => {
      options.signal?.removeEventListener('abort', handleAbort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        handleAbort();
        return;
      }
      options.signal.addEventListener('abort', handleAbort, { once: true });
    }

    worker.onmessage = (event: MessageEvent<DiffWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.requestId !== requestId) {
        return;
      }

      if (msg.type === 'progress') {
        options.onStage?.(msg.stage);
        return;
      }

      if (msg.type === 'result') {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(msg.result);
        return;
      }

      if (msg.type === 'error') {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(msg.error));
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(event.message || 'Diff Web Worker encountered an unexpected error.'));
    };

    worker.onmessageerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Failed to deserialize geometric diff response from Web Worker.'));
    };

    const request: DiffWorkerRequest = {
      type: 'compute-diff',
      requestId,
      baselineBuffer,
      baselineFilename: options.baselineFilename,
      targetBuffer,
      targetFilename: options.targetFilename,
      toleranceMm: options.toleranceMm,
      maxHeatmapDistanceMm: options.maxHeatmapDistanceMm,
    };

    const transferList: Transferable[] =
      baselineBuffer === targetBuffer ? [baselineBuffer] : [baselineBuffer, targetBuffer];

    worker.postMessage(request, transferList);
  });
}

function createBvhDiffGeometry(
  positions: Float32Array,
  normals: Float32Array,
  colors: Float32Array,
  indices: Uint32Array,
): DiffBvhBufferGeometry {
  const raw = new THREE.BufferGeometry();
  raw.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  raw.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  raw.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  raw.setIndex(new THREE.BufferAttribute(indices, 1));
  raw.computeBoundingBox();
  raw.computeBoundingSphere();

  const bvhGeom = raw as unknown as DiffBvhBufferGeometry;
  bvhGeom.boundsTree = new MeshBVH(raw, { strategy: AVERAGE });
  return bvhGeom;
}

/**
 * Reconstructs Three.js `BufferGeometry` + `MeshBVH` scene objects on the main thread
 * from transferred worker `TypedArray` buffers.
 */
export function buildDiffSceneResources(result: GeometricDiffResult): DiffSceneResources {
  const targetGeometry = createBvhDiffGeometry(
    result.targetPositions,
    result.targetNormals,
    result.targetColors,
    result.targetIndices,
  );

  const removedGhostGeometry =
    result.removedIndices.length > 0 && result.removedPositions.length > 0
      ? createBvhDiffGeometry(
          result.removedPositions,
          result.removedNormals,
          result.removedColors,
          result.removedIndices,
        )
      : null;

  return {
    targetGeometry,
    removedGhostGeometry,
    targetSignedDistances: result.targetSignedDistances,
    stats: { ...result.stats },
    disposed: false,
  };
}

/**
 * Instant main-thread tolerance slider recoloring without re-running the Web Worker BVH diff.
 * Mutates `resources.targetGeometry`'s `'color'` `BufferAttribute` in-place and sets `needsUpdate = true`.
 */
export function recolorDiffSceneTarget(
  resources: DiffSceneResources,
  toleranceMm: number,
  maxHeatmapDistanceMm?: number,
): TargetHeatmapRecolorResult {
  const effectiveMax = maxHeatmapDistanceMm ?? resources.stats.maxHeatmapDistanceMm;
  const recolored = buildTargetHeatmapColors(
    resources.targetSignedDistances,
    toleranceMm,
    effectiveMax,
  );

  const targetGeom = resources.targetGeometry as unknown as THREE.BufferGeometry;
  const existingColorAttr = targetGeom.getAttribute('color') as THREE.BufferAttribute | undefined;

  if (
    existingColorAttr &&
    existingColorAttr.array instanceof Float32Array &&
    existingColorAttr.array.length === recolored.colors.length
  ) {
    existingColorAttr.array.set(recolored.colors);
    existingColorAttr.needsUpdate = true;
  } else {
    targetGeom.setAttribute('color', new THREE.BufferAttribute(recolored.colors, 3));
  }

  resources.stats.toleranceMm = toleranceMm;
  if (maxHeatmapDistanceMm !== undefined && Number.isFinite(maxHeatmapDistanceMm)) {
    resources.stats.maxHeatmapDistanceMm = maxHeatmapDistanceMm;
  }
  resources.stats.addedVertexCount = recolored.addedVertexCount;
  resources.stats.recessedTargetVertexCount = recolored.recessedTargetVertexCount;
  resources.stats.unchangedVertexCount = recolored.unchangedVertexCount;
  resources.stats.changedTargetPercent = recolored.changedTargetPercent;

  return recolored;
}

/**
 * Rule 3: Explicitly clears `MeshBVH` `boundsTree` references and disposes `targetGeometry`
 * and `removedGhostGeometry` to prevent WebGL memory leaks / context loss. Idempotent.
 */
export function disposeDiffSceneResources(
  resources: DiffSceneResources | null | undefined,
): void {
  if (!resources || resources.disposed) {
    return;
  }

  resources.targetGeometry.boundsTree = undefined;
  (resources.targetGeometry as unknown as THREE.BufferGeometry).dispose();

  if (resources.removedGhostGeometry) {
    resources.removedGhostGeometry.boundsTree = undefined;
    (resources.removedGhostGeometry as unknown as THREE.BufferGeometry).dispose();
  }

  resources.disposed = true;
}
