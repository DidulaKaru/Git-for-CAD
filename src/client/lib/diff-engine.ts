import { getFileExtension } from '@shared/schemas';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { AVERAGE, type HitPointInfo, MeshBVH } from 'three-mesh-bvh';
import type {
  ComputeGeometricDiffParams,
  GeometricDiffResult,
  MeshDiffStats,
  TargetHeatmapRecolorResult,
} from './diff-types';
import { disposeLoadedMesh, parseMeshArrayBuffer, type Vector3Mm } from './mesh-loader';

const DEFAULT_TOLERANCE_MM = 0.05;
const WELD_TOLERANCE_MM = 1e-4;
const COINCIDENT_EPSILON_MM = 1e-6;
const BVH_EARLY_EXIT_MM = 1e-7;
const GRAZING_DOT_FACTOR = 1e-5;

// Heatmap RGB stops (linear sRGB floats in [0, 1])
const UNCHANGED_GREY_R = 0.52;
const UNCHANGED_GREY_G = 0.53;
const UNCHANGED_GREY_B = 0.57;

const ADDED_GREEN_START_R = 0.16;
const ADDED_GREEN_START_G = 0.78;
const ADDED_GREEN_START_B = 0.44;
const ADDED_GREEN_END_R = 0.04;
const ADDED_GREEN_END_G = 0.98;
const ADDED_GREEN_END_B = 0.36;

const RECESSED_RED_START_R = 0.88;
const RECESSED_RED_START_G = 0.24;
const RECESSED_RED_START_B = 0.24;
const RECESSED_RED_END_R = 1.0;
const RECESSED_RED_END_G = 0.12;
const RECESSED_RED_END_B = 0.16;

const REMOVED_GHOST_RED_START_R = 0.96;
const REMOVED_GHOST_RED_START_G = 0.20;
const REMOVED_GHOST_RED_START_B = 0.22;
const REMOVED_GHOST_RED_END_R = 1.0;
const REMOVED_GHOST_RED_END_G = 0.12;
const REMOVED_GHOST_RED_END_B = 0.16;

function sanitizeMm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(6));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sanitizeToleranceMm(toleranceMm: number | undefined): number {
  if (toleranceMm !== undefined && Number.isFinite(toleranceMm) && toleranceMm >= 0) {
    return toleranceMm;
  }
  return DEFAULT_TOLERANCE_MM;
}

function resolveEffectiveMaxHeatmapMm(
  signedDistances: Float32Array,
  toleranceMm: number,
  maxHeatmapDistanceMm?: number,
): number {
  if (
    maxHeatmapDistanceMm !== undefined &&
    Number.isFinite(maxHeatmapDistanceMm) &&
    maxHeatmapDistanceMm > toleranceMm
  ) {
    return maxHeatmapDistanceMm;
  }

  let maxAbs = 0;
  for (let i = 0; i < signedDistances.length; i++) {
    const absVal = Math.abs(signedDistances[i]!);
    if (absVal > maxAbs) {
      maxAbs = absVal;
    }
  }
  return Math.max(toleranceMm * 4, maxAbs, 0.5);
}

/**
 * Generates per-vertex RGB colors (`Float32Array` of length `signedDistances.length * 3`)
 * for the target mesh (`vB`) from signed surface deviations in millimeters:
 * - Unchanged (`|d| <= toleranceMm`): neutral CAD Grey
 * - Added (`d > toleranceMm`): high-contrast Green ramp
 * - Recessed cut (`d < -toleranceMm`): high-contrast Red ramp
 */
export function buildTargetHeatmapColors(
  signedDistances: Float32Array,
  toleranceMm: number,
  maxHeatmapDistanceMm?: number,
): TargetHeatmapRecolorResult {
  const tol = sanitizeToleranceMm(toleranceMm);
  const effectiveMax = resolveEffectiveMaxHeatmapMm(signedDistances, tol, maxHeatmapDistanceMm);
  const span = Math.max(effectiveMax - tol, 1e-6);

  const vertexCount = signedDistances.length;
  const colors = new Float32Array(vertexCount * 3);

  let addedVertexCount = 0;
  let recessedTargetVertexCount = 0;
  let unchangedVertexCount = 0;

  for (let i = 0; i < vertexCount; i++) {
    const d = signedDistances[i]!;
    const c3 = i * 3;

    if (!Number.isFinite(d) || Math.abs(d) <= tol) {
      unchangedVertexCount += 1;
      colors[c3] = UNCHANGED_GREY_R;
      colors[c3 + 1] = UNCHANGED_GREY_G;
      colors[c3 + 2] = UNCHANGED_GREY_B;
    } else if (d > tol) {
      addedVertexCount += 1;
      const t = Math.min(1, Math.max(0, (d - tol) / span));
      colors[c3] = ADDED_GREEN_START_R + (ADDED_GREEN_END_R - ADDED_GREEN_START_R) * t;
      colors[c3 + 1] = ADDED_GREEN_START_G + (ADDED_GREEN_END_G - ADDED_GREEN_START_G) * t;
      colors[c3 + 2] = ADDED_GREEN_START_B + (ADDED_GREEN_END_B - ADDED_GREEN_START_B) * t;
    } else {
      recessedTargetVertexCount += 1;
      const t = Math.min(1, Math.max(0, (-d - tol) / span));
      colors[c3] = RECESSED_RED_START_R + (RECESSED_RED_END_R - RECESSED_RED_START_R) * t;
      colors[c3 + 1] = RECESSED_RED_START_G + (RECESSED_RED_END_G - RECESSED_RED_START_G) * t;
      colors[c3 + 2] = RECESSED_RED_START_B + (RECESSED_RED_END_B - RECESSED_RED_START_B) * t;
    }
  }

  const changedCount = addedVertexCount + recessedTargetVertexCount;
  const changedTargetPercent =
    vertexCount > 0 ? Number(((changedCount / vertexCount) * 100).toFixed(2)) : 0;

  return {
    colors,
    addedVertexCount,
    recessedTargetVertexCount,
    unchangedVertexCount,
    changedTargetPercent,
  };
}

/**
 * Parses `.stl` (fast path via `STLLoader` without building a redundant pre-weld `MeshBVH`)
 * or `.3mf` (via `parseMeshArrayBuffer` + `mergeGeometries`) into a single position-only
 * `THREE.BufferGeometry` ready for `mergeVertices`.
 */
function parseToPositionOnlyGeometry(
  buffer: ArrayBuffer,
  filename: string,
): THREE.BufferGeometry {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Mesh file "${filename}" is empty (0 bytes).`);
  }

  const ext = getFileExtension(filename);

  if (ext === '.stl') {
    const loader = new STLLoader();
    const rawGeometry = loader.parse(buffer);
    const posAttr = rawGeometry.getAttribute('position');
    if (!posAttr || posAttr.count === 0) {
      rawGeometry.dispose();
      throw new Error(`STL mesh "${filename}" contains zero vertices.`);
    }

    const rawIndex = rawGeometry.getIndex();
    const positionOnly = new THREE.BufferGeometry();
    positionOnly.setAttribute('position', posAttr);
    if (rawIndex) {
      positionOnly.setIndex(rawIndex);
    }
    rawGeometry.dispose();
    return positionOnly;
  }

  if (ext === '.3mf') {
    const loaded = parseMeshArrayBuffer(buffer, filename);
    const subGeometries: THREE.BufferGeometry[] = [];

    try {
      for (const partGeom of loaded.geometries) {
        const asBufferGeom = partGeom as unknown as THREE.BufferGeometry;
        const expanded = asBufferGeom.getIndex() ? asBufferGeom.toNonIndexed() : asBufferGeom;
        const posAttr = expanded.getAttribute('position');

        if (posAttr && posAttr.count > 0) {
          const sub = new THREE.BufferGeometry();
          sub.setAttribute(
            'position',
            expanded === asBufferGeom ? posAttr.clone() : posAttr,
          );
          subGeometries.push(sub);
        }

        if (expanded !== asBufferGeom) {
          expanded.dispose();
        }
      }
    } finally {
      disposeLoadedMesh(loaded);
    }

    if (subGeometries.length === 0) {
      throw new Error(`3MF archive "${filename}" contains no printable mesh geometry.`);
    }

    if (subGeometries.length === 1) {
      return subGeometries[0]!;
    }

    const merged = mergeGeometries(subGeometries, false);
    for (const sub of subGeometries) {
      sub.dispose();
    }

    if (!merged) {
      throw new Error(`Failed to merge multi-part 3MF geometry for "${filename}".`);
    }

    return merged;
  }

  throw new Error(
    `Unsupported mesh file format "${ext || filename}". Only .stl and .3mf meshes are supported.`,
  );
}

/**
 * Welds triangle soup by stripping split face attributes and running `mergeVertices(geom, 1e-4)`,
 * then computes smooth vertex normals and bounding box.
 */
function weldPositionGeometry(
  positionOnlyGeom: THREE.BufferGeometry,
  filename: string,
): THREE.BufferGeometry {
  let welded: THREE.BufferGeometry;
  try {
    welded = mergeVertices(positionOnlyGeom, WELD_TOLERANCE_MM);
  } finally {
    positionOnlyGeom.dispose();
  }

  const posAttr = welded.getAttribute('position');
  const idxAttr = welded.getIndex();
  if (!posAttr || posAttr.count === 0 || !idxAttr || idxAttr.count < 3) {
    welded.dispose();
    throw new Error(`Welded mesh "${filename}" contains zero valid triangles.`);
  }

  welded.computeVertexNormals();
  welded.computeBoundingBox();

  if (!welded.boundingBox || welded.boundingBox.isEmpty()) {
    welded.dispose();
    throw new Error(`Welded mesh "${filename}" produced an empty bounding box.`);
  }

  return welded;
}

/**
 * Precomputes flat outward unit face normals (`3 * triCount` floats) directly from the welded
 * geometry's typed arrays (zero `Vector3` heap allocations).
 *
 * IMPORTANT: Call this AFTER `new MeshBVH(geometry, ...)` because `MeshBVH` reorders
 * `geometry.index` in-place to match leaf order, ensuring `hitInfo.faceIndex` maps 1:1.
 */
function computeFlatFaceNormals(weldedGeometry: THREE.BufferGeometry): Float32Array {
  const posArray = weldedGeometry.getAttribute('position').array as Float32Array;
  const idxArray = weldedGeometry.getIndex()!.array as Uint16Array | Uint32Array;
  const triCount = Math.floor(idxArray.length / 3);
  const faceNormals = new Float32Array(triCount * 3);

  for (let t = 0; t < triCount; t++) {
    const t3 = t * 3;
    const i0 = idxArray[t3]! * 3;
    const i1 = idxArray[t3 + 1]! * 3;
    const i2 = idxArray[t3 + 2]! * 3;

    const ax = posArray[i0]!;
    const ay = posArray[i0 + 1]!;
    const az = posArray[i0 + 2]!;

    const e1x = posArray[i1]! - ax;
    const e1y = posArray[i1 + 1]! - ay;
    const e1z = posArray[i1 + 2]! - az;

    const e2x = posArray[i2]! - ax;
    const e2y = posArray[i2 + 1]! - ay;
    const e2z = posArray[i2 + 2]! - az;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len > 1e-12) {
      const invLen = 1 / len;
      faceNormals[t3] = nx * invLen;
      faceNormals[t3 + 1] = ny * invLen;
      faceNormals[t3 + 2] = nz * invLen;
    }
  }

  return faceNormals;
}

function toStandaloneFloat32Array(source: ArrayLike<number>): Float32Array {
  if (source instanceof Float32Array) {
    return new Float32Array(source);
  }
  return Float32Array.from(source);
}

function toStandaloneUint32Array(source: ArrayLike<number>): Uint32Array {
  if (source instanceof Uint32Array) {
    return new Uint32Array(source);
  }
  return new Uint32Array(source);
}

/**
 * Pure Three.js + `three-mesh-bvh` bidirectional geometric diff engine.
 * Runs identically inside a Dedicated Web Worker or directly in Node/Vitest.
 */
export function computeGeometricDiff(params: ComputeGeometricDiffParams): GeometricDiffResult {
  const startMs = performance.now();
  const toleranceMm = sanitizeToleranceMm(params.toleranceMm);

  params.onStage?.('parsing');
  const baselinePositionOnly = parseToPositionOnlyGeometry(
    params.baselineBuffer,
    params.baselineFilename,
  );

  let targetPositionOnly: THREE.BufferGeometry;
  try {
    targetPositionOnly = parseToPositionOnlyGeometry(params.targetBuffer, params.targetFilename);
  } catch (err) {
    baselinePositionOnly.dispose();
    throw err;
  }

  params.onStage?.('welding');
  let baselineWelded: THREE.BufferGeometry | null = null;
  let targetWelded: THREE.BufferGeometry | null = null;

  try {
    try {
      baselineWelded = weldPositionGeometry(baselinePositionOnly, params.baselineFilename);
    } catch (err) {
      targetPositionOnly.dispose();
      throw err;
    }

    targetWelded = weldPositionGeometry(targetPositionOnly, params.targetFilename);

    params.onStage?.('building-bvh');
    const baselineBvh = new MeshBVH(baselineWelded, { strategy: AVERAGE });
    const targetBvh = new MeshBVH(targetWelded, { strategy: AVERAGE });

    const baselineFaceNormals = computeFlatFaceNormals(baselineWelded);
    const targetFaceNormals = computeFlatFaceNormals(targetWelded);

    params.onStage?.('querying-distances');

    const queryPoint = new THREE.Vector3();
    const hitInfo: HitPointInfo = {
      point: new THREE.Vector3(),
      distance: 0,
      faceIndex: -1,
    };

    // --- Pass A: Target (vB) vertices -> Baseline BVH (vA) ---
    const targetPosAttr = targetWelded.getAttribute('position');
    const targetNormAttr = targetWelded.getAttribute('normal');
    const targetIndexAttr = targetWelded.getIndex()!;

    const targetPosArray = targetPosAttr.array as Float32Array;
    const targetNormArray = targetNormAttr.array as Float32Array;
    const weldedTargetVertices = targetPosAttr.count;
    const targetTriangles = Math.floor(targetIndexAttr.count / 3);

    const targetSignedDistances = new Float32Array(weldedTargetVertices);
    let maxAddedMm = 0;
    let maxRemovedMm = 0;
    let sumAbsTargetDeviationMm = 0;

    for (let i = 0; i < weldedTargetVertices; i++) {
      const p3 = i * 3;
      const px = targetPosArray[p3]!;
      const py = targetPosArray[p3 + 1]!;
      const pz = targetPosArray[p3 + 2]!;

      queryPoint.set(px, py, pz);
      const hit = baselineBvh.closestPointToPoint(queryPoint, hitInfo, BVH_EARLY_EXIT_MM);

      if (!hit || hit.distance <= COINCIDENT_EPSILON_MM) {
        targetSignedDistances[i] = 0;
        continue;
      }

      const dist = hit.distance;
      const dx = px - hit.point.x;
      const dy = py - hit.point.y;
      const dz = pz - hit.point.z;

      const f3 = hit.faceIndex * 3;
      let dot =
        dx * baselineFaceNormals[f3]! +
        dy * baselineFaceNormals[f3 + 1]! +
        dz * baselineFaceNormals[f3 + 2]!;

      if (Math.abs(dot) < GRAZING_DOT_FACTOR * dist) {
        dot =
          dx * targetNormArray[p3]! +
          dy * targetNormArray[p3 + 1]! +
          dz * targetNormArray[p3 + 2]!;
      }

      const signed = dot >= 0 ? dist : -dist;
      targetSignedDistances[i] = signed;
      sumAbsTargetDeviationMm += dist;

      if (signed > toleranceMm && dist > maxAddedMm) {
        maxAddedMm = dist;
      } else if (signed < -toleranceMm && dist > maxRemovedMm) {
        maxRemovedMm = dist;
      }
    }

    // --- Pass B: Baseline (vA) vertices -> Target BVH (vB) ---
    const baselinePosAttr = baselineWelded.getAttribute('position');
    const baselineNormAttr = baselineWelded.getAttribute('normal');
    const baselineIndexAttr = baselineWelded.getIndex()!;

    const baselinePosArray = baselinePosAttr.array as Float32Array;
    const baselineNormArray = baselineNormAttr.array as Float32Array;
    const baselineIdxArray = baselineIndexAttr.array as Uint16Array | Uint32Array;
    const weldedBaselineVertices = baselinePosAttr.count;
    const baselineTriangles = Math.floor(baselineIndexAttr.count / 3);

    const baselineSignedDistances = new Float32Array(weldedBaselineVertices);
    const isBaselineVertexRemoved = new Uint8Array(weldedBaselineVertices);
    let removedBaselineVertexCount = 0;

    for (let j = 0; j < weldedBaselineVertices; j++) {
      const p3 = j * 3;
      const px = baselinePosArray[p3]!;
      const py = baselinePosArray[p3 + 1]!;
      const pz = baselinePosArray[p3 + 2]!;

      queryPoint.set(px, py, pz);
      const hit = targetBvh.closestPointToPoint(queryPoint, hitInfo, BVH_EARLY_EXIT_MM);

      if (!hit || hit.distance <= COINCIDENT_EPSILON_MM) {
        baselineSignedDistances[j] = 0;
        continue;
      }

      const dist = hit.distance;
      const dx = px - hit.point.x;
      const dy = py - hit.point.y;
      const dz = pz - hit.point.z;

      const f3 = hit.faceIndex * 3;
      let dot =
        dx * targetFaceNormals[f3]! +
        dy * targetFaceNormals[f3 + 1]! +
        dz * targetFaceNormals[f3 + 2]!;

      if (Math.abs(dot) < GRAZING_DOT_FACTOR * dist) {
        dot =
          dx * baselineNormArray[p3]! +
          dy * baselineNormArray[p3 + 1]! +
          dz * baselineNormArray[p3 + 2]!;
      }

      baselineSignedDistances[j] = dot >= 0 ? dist : -dist;

      if (dist > toleranceMm && dot >= -GRAZING_DOT_FACTOR * dist) {
        isBaselineVertexRemoved[j] = 1;
        removedBaselineVertexCount += 1;
        if (dist > maxRemovedMm) {
          maxRemovedMm = dist;
        }
      }
    }

    const effectiveMaxHeatmapMm =
      params.maxHeatmapDistanceMm !== undefined &&
      Number.isFinite(params.maxHeatmapDistanceMm) &&
      params.maxHeatmapDistanceMm > toleranceMm
        ? params.maxHeatmapDistanceMm
        : Math.max(toleranceMm * 4, maxAddedMm, maxRemovedMm, 0.5);

    const targetHeatmap = buildTargetHeatmapColors(
      targetSignedDistances,
      toleranceMm,
      effectiveMaxHeatmapMm,
    );

    // --- Extract compact z-fighting-free Removed Ghost Overlay Mesh ---
    let removedPositions: Float32Array;
    let removedNormals: Float32Array;
    let removedIndices: Uint32Array;
    let removedColors: Float32Array;
    let removedOverlayTriangles = 0;

    if (removedBaselineVertexCount > 0) {
      const remap = new Int32Array(weldedBaselineVertices);
      remap.fill(-1);
      let compactVertexCount = 0;

      for (let t = 0; t < baselineTriangles; t++) {
        const t3 = t * 3;
        const a = baselineIdxArray[t3]!;
        const b = baselineIdxArray[t3 + 1]!;
        const c = baselineIdxArray[t3 + 2]!;

        if (
          isBaselineVertexRemoved[a] === 1 ||
          isBaselineVertexRemoved[b] === 1 ||
          isBaselineVertexRemoved[c] === 1
        ) {
          removedOverlayTriangles += 1;
          if (remap[a] === -1) {
            remap[a] = compactVertexCount++;
          }
          if (remap[b] === -1) {
            remap[b] = compactVertexCount++;
          }
          if (remap[c] === -1) {
            remap[c] = compactVertexCount++;
          }
        }
      }

      if (removedOverlayTriangles > 0 && compactVertexCount > 0) {
        removedPositions = new Float32Array(compactVertexCount * 3);
        removedNormals = new Float32Array(compactVertexCount * 3);
        removedColors = new Float32Array(compactVertexCount * 3);
        removedIndices = new Uint32Array(removedOverlayTriangles * 3);

        const ghostSpan = Math.max(effectiveMaxHeatmapMm - toleranceMm, 1e-6);

        for (let origIdx = 0; origIdx < weldedBaselineVertices; origIdx++) {
          const compactIdx = remap[origIdx]!;
          if (compactIdx === -1) continue;

          const src3 = origIdx * 3;
          const dst3 = compactIdx * 3;

          removedPositions[dst3] = baselinePosArray[src3]!;
          removedPositions[dst3 + 1] = baselinePosArray[src3 + 1]!;
          removedPositions[dst3 + 2] = baselinePosArray[src3 + 2]!;

          removedNormals[dst3] = baselineNormArray[src3]!;
          removedNormals[dst3 + 1] = baselineNormArray[src3 + 1]!;
          removedNormals[dst3 + 2] = baselineNormArray[src3 + 2]!;

          const removedDist = Math.max(0, baselineSignedDistances[origIdx]!);
          const t = Math.min(1, Math.max(0, (removedDist - toleranceMm) / ghostSpan));
          removedColors[dst3] =
            REMOVED_GHOST_RED_START_R +
            (REMOVED_GHOST_RED_END_R - REMOVED_GHOST_RED_START_R) * t;
          removedColors[dst3 + 1] =
            REMOVED_GHOST_RED_START_G +
            (REMOVED_GHOST_RED_END_G - REMOVED_GHOST_RED_START_G) * t;
          removedColors[dst3 + 2] =
            REMOVED_GHOST_RED_START_B +
            (REMOVED_GHOST_RED_END_B - REMOVED_GHOST_RED_START_B) * t;
        }

        let writeOffset = 0;
        for (let t = 0; t < baselineTriangles; t++) {
          const t3 = t * 3;
          const a = baselineIdxArray[t3]!;
          const b = baselineIdxArray[t3 + 1]!;
          const c = baselineIdxArray[t3 + 2]!;

          if (
            isBaselineVertexRemoved[a] === 1 ||
            isBaselineVertexRemoved[b] === 1 ||
            isBaselineVertexRemoved[c] === 1
          ) {
            removedIndices[writeOffset++] = remap[a]!;
            removedIndices[writeOffset++] = remap[b]!;
            removedIndices[writeOffset++] = remap[c]!;
          }
        }
      } else {
        removedPositions = new Float32Array(0);
        removedNormals = new Float32Array(0);
        removedIndices = new Uint32Array(0);
        removedColors = new Float32Array(0);
        removedOverlayTriangles = 0;
      }
    } else {
      removedPositions = new Float32Array(0);
      removedNormals = new Float32Array(0);
      removedIndices = new Uint32Array(0);
      removedColors = new Float32Array(0);
    }

    // --- Bounding Box & Aggregate Stats ---
    const baselineBox = baselineWelded.boundingBox!;
    const targetBox = targetWelded.boundingBox!;
    const overallBox = baselineBox.clone().union(targetBox);

    const baseSizeVec = new THREE.Vector3();
    const targetSizeVec = new THREE.Vector3();
    const overallSizeVec = new THREE.Vector3();
    const overallCenterVec = new THREE.Vector3();

    baselineBox.getSize(baseSizeVec);
    targetBox.getSize(targetSizeVec);
    overallBox.getSize(overallSizeVec);
    overallBox.getCenter(overallCenterVec);

    const baselineBoundingBoxMm: Vector3Mm = {
      x: sanitizeMm(baseSizeVec.x),
      y: sanitizeMm(baseSizeVec.y),
      z: sanitizeMm(baseSizeVec.z),
    };

    const targetBoundingBoxMm: Vector3Mm = {
      x: sanitizeMm(targetSizeVec.x),
      y: sanitizeMm(targetSizeVec.y),
      z: sanitizeMm(targetSizeVec.z),
    };

    const boundingBoxDeltaMm: Vector3Mm = {
      x: sanitizeMm(targetBoundingBoxMm.x - baselineBoundingBoxMm.x),
      y: sanitizeMm(targetBoundingBoxMm.y - baselineBoundingBoxMm.y),
      z: sanitizeMm(targetBoundingBoxMm.z - baselineBoundingBoxMm.z),
    };

    const overallCenterMm: Vector3Mm = {
      x: sanitizeMm(overallCenterVec.x),
      y: sanitizeMm(overallCenterVec.y),
      z: sanitizeMm(overallCenterVec.z),
    };

    const overallMinMm: Vector3Mm = {
      x: sanitizeMm(overallBox.min.x),
      y: sanitizeMm(overallBox.min.y),
      z: sanitizeMm(overallBox.min.z),
    };

    const maxDimensionMm = sanitizeMm(
      Math.max(overallSizeVec.x, overallSizeVec.y, overallSizeVec.z),
    );

    const targetPositions = toStandaloneFloat32Array(targetPosArray);
    const targetNormals = toStandaloneFloat32Array(targetNormArray);
    const targetIndices = toStandaloneUint32Array(targetIndexAttr.array);

    const meanAbsTargetDeviationMm =
      weldedTargetVertices > 0
        ? sanitizeMm(sumAbsTargetDeviationMm / weldedTargetVertices)
        : 0;

    const computeDurationMs = Number((performance.now() - startMs).toFixed(2));

    const stats: MeshDiffStats = {
      baselineTriangles,
      targetTriangles,
      weldedBaselineVertices,
      weldedTargetVertices,
      removedOverlayTriangles,
      addedVertexCount: targetHeatmap.addedVertexCount,
      removedBaselineVertexCount,
      recessedTargetVertexCount: targetHeatmap.recessedTargetVertexCount,
      unchangedVertexCount: targetHeatmap.unchangedVertexCount,
      changedTargetPercent: targetHeatmap.changedTargetPercent,
      maxAddedMm: sanitizeMm(maxAddedMm),
      maxRemovedMm: sanitizeMm(maxRemovedMm),
      meanAbsTargetDeviationMm,
      baselineBoundingBoxMm,
      targetBoundingBoxMm,
      boundingBoxDeltaMm,
      overallCenterMm,
      overallMinMm,
      maxDimensionMm,
      toleranceMm: sanitizeMm(toleranceMm),
      maxHeatmapDistanceMm: sanitizeMm(effectiveMaxHeatmapMm),
      computeDurationMs,
    };

    const result: GeometricDiffResult = {
      targetPositions,
      targetNormals,
      targetIndices,
      targetColors: targetHeatmap.colors,
      targetSignedDistances,
      removedPositions,
      removedNormals,
      removedIndices,
      removedColors,
      baselineSignedDistances,
      stats,
    };

    params.onStage?.('complete');
    return result;
  } finally {
    baselineWelded?.dispose();
    targetWelded?.dispose();
  }
}

/**
 * Returns deduplicated `ArrayBuffer[]` backing all 10 typed arrays in `GeometricDiffResult`
 * for zero-copy `postMessage` transfer out of `diff.worker.ts`.
 */
export function collectDiffTransferables(result: GeometricDiffResult): ArrayBuffer[] {
  const views: ArrayBufferView[] = [
    result.targetPositions,
    result.targetNormals,
    result.targetIndices,
    result.targetColors,
    result.targetSignedDistances,
    result.removedPositions,
    result.removedNormals,
    result.removedIndices,
    result.removedColors,
    result.baselineSignedDistances,
  ];

  const uniqueBuffers = new Set<ArrayBuffer>();
  for (const view of views) {
    if (view.buffer instanceof ArrayBuffer) {
      uniqueBuffers.add(view.buffer);
    }
  }

  return Array.from(uniqueBuffers);
}
