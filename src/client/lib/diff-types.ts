import type * as THREE from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import type { Vector3Mm } from './mesh-loader';

export type DiffPipelineStage =
  | 'fetching'
  | 'parsing'
  | 'welding'
  | 'building-bvh'
  | 'querying-distances'
  | 'complete';

export type DiffViewMode = 'combined' | 'target-only' | 'removed-only';

export interface DiffBvhBufferGeometry extends Omit<THREE.BufferGeometry, 'boundsTree'> {
  boundsTree?: MeshBVH;
}

export interface MeshDiffStats {
  baselineTriangles: number;
  targetTriangles: number;
  weldedBaselineVertices: number;
  weldedTargetVertices: number;
  removedOverlayTriangles: number;
  addedVertexCount: number;
  removedBaselineVertexCount: number;
  recessedTargetVertexCount: number;
  unchangedVertexCount: number;
  changedTargetPercent: number;
  maxAddedMm: number;
  maxRemovedMm: number;
  meanAbsTargetDeviationMm: number;
  baselineBoundingBoxMm: Vector3Mm;
  targetBoundingBoxMm: Vector3Mm;
  boundingBoxDeltaMm: Vector3Mm;
  overallCenterMm: Vector3Mm;
  overallMinMm: Vector3Mm;
  maxDimensionMm: number;
  toleranceMm: number;
  maxHeatmapDistanceMm: number;
  computeDurationMs: number;
}

export interface GeometricDiffResult {
  targetPositions: Float32Array;
  targetNormals: Float32Array;
  targetIndices: Uint32Array;
  targetColors: Float32Array;
  targetSignedDistances: Float32Array;
  removedPositions: Float32Array;
  removedNormals: Float32Array;
  removedIndices: Uint32Array;
  removedColors: Float32Array;
  baselineSignedDistances: Float32Array;
  stats: MeshDiffStats;
}

export interface ComputeGeometricDiffParams {
  baselineBuffer: ArrayBuffer;
  baselineFilename: string;
  targetBuffer: ArrayBuffer;
  targetFilename: string;
  toleranceMm?: number;
  maxHeatmapDistanceMm?: number;
  onStage?: (stage: DiffPipelineStage) => void;
}

export interface TargetHeatmapRecolorResult {
  colors: Float32Array;
  addedVertexCount: number;
  recessedTargetVertexCount: number;
  unchangedVertexCount: number;
  changedTargetPercent: number;
}

export type DiffWorkerRequest = {
  type: 'compute-diff';
  requestId: string;
  baselineBuffer: ArrayBuffer;
  baselineFilename: string;
  targetBuffer: ArrayBuffer;
  targetFilename: string;
  toleranceMm?: number;
  maxHeatmapDistanceMm?: number;
};

export type DiffWorkerResponse =
  | {
      type: 'progress';
      requestId: string;
      stage: DiffPipelineStage;
    }
  | {
      type: 'result';
      requestId: string;
      result: GeometricDiffResult;
    }
  | {
      type: 'error';
      requestId: string;
      error: string;
    };

export interface DiffSceneResources {
  targetGeometry: DiffBvhBufferGeometry;
  removedGhostGeometry: DiffBvhBufferGeometry | null;
  targetSignedDistances: Float32Array;
  stats: MeshDiffStats;
  disposed: boolean;
}
