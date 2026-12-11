import { getFileExtension } from '@shared/schemas';
import * as THREE from 'three';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { MeshBVH } from 'three-mesh-bvh';

export type MeshFormat = 'stl' | '3mf';

export interface BvhBufferGeometry extends Omit<THREE.BufferGeometry, 'boundsTree'> {
  boundsTree?: MeshBVH;
}

export interface Vector3Mm {
  x: number;
  y: number;
  z: number;
}

export type MeshScaleWarningCode =
  | 'LIKELY_METERS'
  | 'POSSIBLE_INCHES_OR_CM'
  | 'EXCEEDS_BUILD_VOLUME';

export interface MeshScaleWarning {
  code: MeshScaleWarningCode;
  severity: 'error' | 'warning';
  message: string;
}

export interface LoadedMeshPart {
  name: string;
  geometry: BvhBufferGeometry;
  material: THREE.Material | THREE.Material[] | null;
}

export interface LoadedMeshAsset {
  filename: string;
  format: MeshFormat;
  parts: LoadedMeshPart[];
  geometries: BvhBufferGeometry[];
  materials: THREE.Material[];
  textures: THREE.Texture[];
  boundingBoxMm: Vector3Mm;
  min: Vector3Mm;
  max: Vector3Mm;
  center: Vector3Mm;
  maxDimensionMm: number;
  triangleCount: number;
  vertexCount: number;
  scaleWarning: MeshScaleWarning | null;
  disposed: boolean;
}

const THREE_MF_UNIT_TO_MM: Record<string, number> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

function sanitizeMm(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(6));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Pure heuristic check that catches common CAD unit/scaling mistakes before slicing or printing.
 */
export function detectMeshScaleWarning(dimsMm: {
  x: number;
  y: number;
  z: number;
}): MeshScaleWarning | null {
  const maxDim = Math.max(dimsMm.x, dimsMm.y, dimsMm.z);
  if (!Number.isFinite(maxDim) || maxDim <= 0) {
    return null;
  }

  if (maxDim > 0 && maxDim < 1.0) {
    return {
      code: 'LIKELY_METERS',
      severity: 'error',
      message: `Max dimension is ${maxDim.toFixed(3)} mm (< 1 mm) — likely exported in meters instead of millimeters (1000× too small).`,
    };
  }

  if (maxDim >= 1.0 && maxDim < 4.0) {
    return {
      code: 'POSSIBLE_INCHES_OR_CM',
      severity: 'warning',
      message: `Max dimension is ${maxDim.toFixed(2)} mm (< 4 mm) — verify CAD export units are millimeters (mm) rather than inches or centimeters.`,
    };
  }

  if (maxDim > 1000) {
    return {
      code: 'EXCEEDS_BUILD_VOLUME',
      severity: 'warning',
      message: `Max dimension is ${maxDim.toFixed(1)} mm (> 1000 mm) — exceeds standard printer build volumes; check for µm or unscaled export units.`,
    };
  }

  return null;
}

function resolveMeshFormat(filename: string): MeshFormat {
  const ext = getFileExtension(filename);
  if (ext === '.stl') return 'stl';
  if (ext === '.3mf') return '3mf';
  throw new Error(
    `Unsupported mesh file format "${ext || filename}". Only .stl and .3mf meshes are supported.`,
  );
}

// --- Lightweight XML DOMParser fallback so ThreeMFLoader works in Node/Vitest without jsdom ---

interface MinimalXmlAttr {
  name: string;
  value: string;
  specified: true;
}

class MinimalXmlNode {
  public readonly nodeName: string;
  public readonly localName: string;
  public readonly attributes: MinimalXmlAttr[] = [];
  public readonly children: MinimalXmlNode[] = [];
  public textContent = '';
  private readonly attrMap = new Map<string, string>();
  private readonly nsPrefixMap: Map<string, string>;

  constructor(nodeName: string, parentNsMap?: Map<string, string>) {
    this.nodeName = nodeName;
    const colonIdx = nodeName.indexOf(':');
    this.localName = colonIdx >= 0 ? nodeName.slice(colonIdx + 1) : nodeName;
    this.nsPrefixMap = new Map(parentNsMap);
  }

  public setAttr(name: string, value: string): void {
    this.attrMap.set(name, value);
    this.attributes.push({ name, value, specified: true });
    if (name.startsWith('xmlns:')) {
      this.nsPrefixMap.set(name.slice(6), value);
    }
  }

  public getAttribute(name: string): string | null {
    return this.attrMap.get(name) ?? null;
  }

  public getAttributeNS(namespace: string | null, localName: string): string | null {
    if (namespace) {
      for (const [prefix, uri] of this.nsPrefixMap.entries()) {
        if (uri === namespace) {
          const prefixed = this.attrMap.get(`${prefix}:${localName}`);
          if (prefixed !== undefined) return prefixed;
        }
      }
    }
    if (this.attrMap.has(localName)) {
      return this.attrMap.get(localName) ?? null;
    }
    for (const [attrName, attrVal] of this.attrMap.entries()) {
      if (attrName.endsWith(`:${localName}`)) {
        return attrVal;
      }
    }
    return null;
  }

  public querySelector(selector: string): MinimalXmlNode | null {
    const matches = this.querySelectorAll(selector);
    return matches[0] ?? null;
  }

  public querySelectorAll(selector: string): MinimalXmlNode[] {
    const parts = selector
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    if (parts.length === 0) return [];

    let candidates: MinimalXmlNode[] = [this];
    for (const tag of parts) {
      const next: MinimalXmlNode[] = [];
      const seen = new Set<MinimalXmlNode>();
      for (const root of candidates) {
        collectDescendantsByTag(root, tag, next, seen);
      }
      candidates = next;
    }
    return candidates;
  }

  public getElementsByTagNameNS(namespace: string | null, localName: string): MinimalXmlNode[] {
    const results: MinimalXmlNode[] = [];
    const targetLocal = localName.toLowerCase();
    const visit = (node: MinimalXmlNode): void => {
      for (const child of node.children) {
        if (child.localName.toLowerCase() === targetLocal) {
          if (!namespace || child.matchesNamespace(namespace)) {
            results.push(child);
          }
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  private matchesNamespace(namespace: string): boolean {
    const colonIdx = this.nodeName.indexOf(':');
    if (colonIdx < 0) return true;
    const prefix = this.nodeName.slice(0, colonIdx);
    return this.nsPrefixMap.get(prefix) === namespace;
  }
}

function collectDescendantsByTag(
  root: MinimalXmlNode,
  lowerTag: string,
  out: MinimalXmlNode[],
  seen: Set<MinimalXmlNode>,
): void {
  for (const child of root.children) {
    if (
      (child.nodeName.toLowerCase() === lowerTag || child.localName.toLowerCase() === lowerTag) &&
      !seen.has(child)
    ) {
      seen.add(child);
      out.push(child);
    }
    collectDescendantsByTag(child, lowerTag, out, seen);
  }
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseMinimalXmlDocument(xmlText: string): {
  documentElement: MinimalXmlNode;
  querySelector: (selector: string) => MinimalXmlNode | null;
  querySelectorAll: (selector: string) => MinimalXmlNode[];
} {
  const virtualRoot = new MinimalXmlNode('#document');
  const stack: MinimalXmlNode[] = [virtualRoot];

  const tokenRegex =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  let match: RegExpExecArray | null = tokenRegex.exec(xmlText);
  while (match !== null) {
    const [, cdataText, closingTag, openingTag, rawAttrs, selfClosing, plainText] = match;
    const current = stack[stack.length - 1];

    if (openingTag && current) {
      const elem = new MinimalXmlNode(openingTag, current['nsPrefixMap']);
      if (rawAttrs) {
        attrRegex.lastIndex = 0;
        let attrMatch: RegExpExecArray | null = attrRegex.exec(rawAttrs);
        while (attrMatch !== null) {
          const attrName = attrMatch[1];
          const attrVal = attrMatch[2] ?? attrMatch[3] ?? '';
          if (attrName) {
            elem.setAttr(attrName, decodeXmlEntities(attrVal));
          }
          attrMatch = attrRegex.exec(rawAttrs);
        }
      }
      current.children.push(elem);
      if (!selfClosing) {
        stack.push(elem);
      }
    } else if (closingTag) {
      if (stack.length > 1) {
        const closed = stack.pop();
        const parent = stack[stack.length - 1];
        if (closed && parent) {
          parent.textContent += closed.textContent;
        }
      }
    } else if (cdataText !== undefined && current) {
      current.textContent += cdataText;
    } else if (plainText !== undefined && current) {
      const trimmed = plainText.trim();
      if (trimmed.length > 0) {
        current.textContent += decodeXmlEntities(plainText);
      }
    }

    match = tokenRegex.exec(xmlText);
  }

  const documentElement = virtualRoot.children[0] ?? new MinimalXmlNode('empty');
  return {
    documentElement,
    querySelector: (selector: string) => virtualRoot.querySelector(selector),
    querySelectorAll: (selector: string) => virtualRoot.querySelectorAll(selector),
  };
}

function parseThreeMfGroup(buffer: ArrayBuffer): THREE.Group {
  const g = globalThis as unknown as { DOMParser?: typeof DOMParser };
  const NativeDOMParser = g.DOMParser;
  let detectedRootUnit = 'millimeter';

  class InstrumentedDOMParser {
    private readonly native = NativeDOMParser ? new NativeDOMParser() : null;

    public parseFromString(text: string, type: DOMParserSupportedType): Document {
      const doc = this.native
        ? this.native.parseFromString(text, type)
        : (parseMinimalXmlDocument(text) as unknown as Document);

      const docElem = doc?.documentElement;
      if (docElem && docElem.nodeName.toLowerCase() === 'model') {
        const unitAttr = docElem.getAttribute('unit');
        detectedRootUnit = (unitAttr || 'millimeter').trim().toLowerCase();
      }
      return doc;
    }
  }

  g.DOMParser = InstrumentedDOMParser as unknown as typeof DOMParser;
  try {
    const loader = new ThreeMFLoader();
    const group = loader.parse(buffer);
    const unitScale = THREE_MF_UNIT_TO_MM[detectedRootUnit] ?? 1;
    if (
      unitScale !== 1 &&
      group.scale.x === 1 &&
      group.scale.y === 1 &&
      group.scale.z === 1
    ) {
      group.scale.setScalar(unitScale);
    }
    return group;
  } finally {
    if (NativeDOMParser) {
      g.DOMParser = NativeDOMParser;
    } else {
      delete g.DOMParser;
    }
  }
}

function collectMaterialTextures(
  material: THREE.Material,
  textureSet: Set<THREE.Texture>,
): void {
  const record = material as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (
      val &&
      typeof val === 'object' &&
      'isTexture' in val &&
      (val as THREE.Texture).isTexture === true
    ) {
      textureSet.add(val as THREE.Texture);
    }
  }
}

function prepareBvhGeometry(rawGeometry: THREE.BufferGeometry): BvhBufferGeometry {
  if (!rawGeometry.getAttribute('normal')) {
    rawGeometry.computeVertexNormals();
  }
  rawGeometry.computeBoundingBox();
  const geometry = rawGeometry as unknown as BvhBufferGeometry;
  geometry.boundsTree = new MeshBVH(rawGeometry);
  return geometry;
}

/**
 * Parses an `.stl` (binary or ASCII) or `.3mf` `ArrayBuffer` into Three.js geometries
 * accelerated with `MeshBVH`, preserving 3MF build-item transforms/unit scales and
 * computing exact millimeter bounding box metrics + unit scale warnings.
 */
export function parseMeshArrayBuffer(
  buffer: ArrayBuffer,
  filename: string,
): LoadedMeshAsset {
  if (!buffer || buffer.byteLength === 0) {
    throw new Error(`Mesh file "${filename}" is empty (0 bytes).`);
  }

  const format = resolveMeshFormat(filename);
  const parts: LoadedMeshPart[] = [];
  const geometries: BvhBufferGeometry[] = [];
  const materialSet = new Set<THREE.Material>();
  const textureSet = new Set<THREE.Texture>();

  if (format === 'stl') {
    const loader = new STLLoader();
    const rawGeometry = loader.parse(buffer);
    const posAttr = rawGeometry.getAttribute('position');
    if (!posAttr || posAttr.count === 0) {
      rawGeometry.dispose();
      throw new Error(`STL mesh "${filename}" contains zero vertices.`);
    }

    const geometry = prepareBvhGeometry(rawGeometry);
    geometries.push(geometry);
    parts.push({
      name: filename,
      geometry,
      material: null,
    });
  } else {
    const rootGroup = parseThreeMfGroup(buffer);
    rootGroup.updateMatrixWorld(true);

    let meshIndex = 0;
    rootGroup.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;

      const posAttr = mesh.geometry.getAttribute('position');
      if (!posAttr || posAttr.count === 0) {
        mesh.geometry.dispose();
        return;
      }

      const cloned = mesh.geometry.clone();
      mesh.geometry.dispose();

      cloned.applyMatrix4(mesh.matrixWorld);
      if (!cloned.getAttribute('normal')) {
        cloned.computeVertexNormals();
      } else {
        cloned.normalizeNormals();
      }

      const geometry = prepareBvhGeometry(cloned);
      geometries.push(geometry);

      const meshMaterial = mesh.material ?? null;
      if (Array.isArray(meshMaterial)) {
        for (const mat of meshMaterial) {
          if (mat) {
            materialSet.add(mat);
            collectMaterialTextures(mat, textureSet);
          }
        }
      } else if (meshMaterial) {
        materialSet.add(meshMaterial);
        collectMaterialTextures(meshMaterial, textureSet);
      }

      meshIndex += 1;
      parts.push({
        name: mesh.name || `${filename}#${meshIndex}`,
        geometry,
        material: meshMaterial,
      });
    });

    if (geometries.length === 0) {
      throw new Error(`3MF archive "${filename}" contains no printable mesh geometry.`);
    }
  }

  const overallBox = new THREE.Box3();
  let triangleCount = 0;
  let vertexCount = 0;

  for (const geometry of geometries) {
    if (!geometry.boundingBox) {
      geometry.computeBoundingBox();
    }
    if (geometry.boundingBox && !geometry.boundingBox.isEmpty()) {
      overallBox.union(geometry.boundingBox);
    }

    const posAttr = geometry.getAttribute('position');
    const vCount = posAttr ? posAttr.count : 0;
    vertexCount += vCount;

    const indexAttr = geometry.getIndex();
    triangleCount += indexAttr
      ? Math.floor(indexAttr.count / 3)
      : Math.floor(vCount / 3);
  }

  if (overallBox.isEmpty()) {
    for (const geometry of geometries) {
      geometry.boundsTree = undefined;
      geometry.dispose();
    }
    throw new Error(`Mesh "${filename}" produced an empty bounding box.`);
  }

  const sizeVec = new THREE.Vector3();
  const centerVec = new THREE.Vector3();
  overallBox.getSize(sizeVec);
  overallBox.getCenter(centerVec);

  const boundingBoxMm: Vector3Mm = {
    x: sanitizeMm(sizeVec.x),
    y: sanitizeMm(sizeVec.y),
    z: sanitizeMm(sizeVec.z),
  };

  const min: Vector3Mm = {
    x: sanitizeMm(overallBox.min.x),
    y: sanitizeMm(overallBox.min.y),
    z: sanitizeMm(overallBox.min.z),
  };

  const max: Vector3Mm = {
    x: sanitizeMm(overallBox.max.x),
    y: sanitizeMm(overallBox.max.y),
    z: sanitizeMm(overallBox.max.z),
  };

  const center: Vector3Mm = {
    x: sanitizeMm(centerVec.x),
    y: sanitizeMm(centerVec.y),
    z: sanitizeMm(centerVec.z),
  };

  const maxDimensionMm = Math.max(boundingBoxMm.x, boundingBoxMm.y, boundingBoxMm.z);
  const scaleWarning = detectMeshScaleWarning(boundingBoxMm);

  return {
    filename,
    format,
    parts,
    geometries,
    materials: Array.from(materialSet),
    textures: Array.from(textureSet),
    boundingBoxMm,
    min,
    max,
    center,
    maxDimensionMm,
    triangleCount,
    vertexCount,
    scaleWarning,
    disposed: false,
  };
}

/**
 * Streams a mesh binary directly from a presigned Cloudflare R2 `GET` URL and parses it.
 */
export async function fetchAndParseMesh(
  downloadUrl: string,
  filename: string,
  fetchImpl: typeof fetch = fetch,
): Promise<LoadedMeshAsset> {
  const response = await fetchImpl(downloadUrl, {
    method: 'GET',
  });

  if (!response.ok) {
    throw new Error(
      `Failed to download mesh "${filename}" from R2 (${response.status} ${response.statusText}).`,
    );
  }

  const buffer = await response.arrayBuffer();
  return parseMeshArrayBuffer(buffer, filename);
}

/**
 * Rule 3: Explicitly disposes every BufferGeometry, clears every MeshBVH boundsTree,
 * and disposes any parsed Material and Texture objects. Safe/idempotent if called multiple times.
 */
export function disposeLoadedMesh(asset: LoadedMeshAsset | null | undefined): void {
  if (!asset || asset.disposed) {
    return;
  }

  for (const geometry of asset.geometries) {
    geometry.boundsTree = undefined;
    geometry.dispose();
  }

  const allTextures = new Set<THREE.Texture>(asset.textures);
  for (const material of asset.materials) {
    collectMaterialTextures(material, allTextures);
  }

  for (const texture of allTextures) {
    texture.dispose();
  }

  for (const material of asset.materials) {
    material.dispose();
  }

  asset.disposed = true;
}
