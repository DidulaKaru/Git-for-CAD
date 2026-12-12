# Implementation & Sprint Plan

This document outlines the phased development roadmap for **Git-for-CAD**, utilizing the **Google Antigravity IDE** with **Gemini 4 Carbon** (Orchestrator/Architecture) and **Gemini 4 Neon** (Execution/Scaffolding).

## Workspace Rules (`AGENTS.md`)
Before beginning Sprint 1, enforce these hard invariants in the repository root:
* **Deployment Layout:** Single Vite + Hono Cloudflare Worker using Cloudflare Workers Static Assets (`wrangler.toml`). Serving the React SPA and `/api/*` from the same origin eliminates API CORS completely.
* **Stack:** Hono (Zod RPC), Better Auth, Drizzle ORM, React 19, Vite, Tailwind v4, shadcn/ui.
* **Database:** Cloudflare D1. Use D1 Session Bookmarks for read-your-own-writes consistency and `db.batch()` for atomic multi-part commits.
* **Lock Writes:** Always verify `result.meta.changes === 1` on D1 lock updates to prevent race conditions. Locks never auto-expire; support manual Force-Unlock.
* **File Storage:** Never proxy binary CAD/mesh files through the API. Use Cloudflare R2 presigned URLs (`aws4fetch`) for `PUT` and `GET`, backed by a live Cloudflare R2 Dev bucket during local development.
* **Domain Scope:** Strict `1 CAD = 1 Mesh` cardinality per part, `requires_mesh` boolean (auto-`false` for `.sldasm`, toggleable for reference CAD), and no part quantity fields.
* **3D Viewer:** Use `@react-three/fiber` >= 9.8.0. The `<Canvas>` must use `frameloop="demand"`. Explicitly call `dispose()` on all geometries, materials, and BVH trees on unmount.

---

## Sprint 1: Core PDM Vault & Architecture (Weeks 1-2) — ✅ Completed
**Goal:** Stand up the single-Worker Vite + Hono project, D1 database ledger, Better Auth, atomic multi-part commits, and content-addressed R2 uploads/downloads.

* **Task 1.1: Database Schema, Auth & Locking (Use Carbon 4)**
  * Design the Drizzle D1 schema:
    * Better Auth tables (`users` with `role: 'admin' | 'member'`, `sessions`, `accounts`, `verifications`)—flat permissions for Sprint 1.
    * Domain tables: `projects`, `parts` (`part_slug`, `requires_mesh` default `true` and auto-`false` for `.sldasm`), `snapshots` (immutable versions with commit message & author), `snapshot_manifests` (maps `part_id` to `cad_hash`, `mesh_hash`, `cad_version`, `mesh_version`), and `locks` (non-expiring check-out locks).
  * Implement D1 optimistic compare-and-swap lock acquisition (`meta.changes === 1`), manual **Force-Unlock**, and atomic multi-part snapshot commits via `db.batch()`.
* **Task 1.2: Single-Worker API, Auth & R2 Plumbing (Use Neon 4)**
  * Scaffold the single `wrangler.toml` Vite + Hono Worker serving the React SPA and `/api/*` from one origin.
  * Configure Better Auth (`/api/auth/*`) with Email/Password and GitHub OAuth on D1.
  * Scaffold Hono Zod RPC routes and `aws4fetch` presigned URL generation against a live Cloudflare R2 Dev bucket.
  * Write the browser-side Web Crypto `SHA-256` hashing utility.
* **Task 1.3: Foundation UI (Use Neon 4)**
  * Scaffold the React 19 dashboard and sign-in flows using `shadcn/ui`.
  * Build the Project view with multi-part check-out controls, manual Force-Unlock button, `requires_mesh` toggle, two-slot (`1:1` CAD + Mesh) drag-and-drop upload zone, and atomic multi-part Commit dialog.
* **Gate / Verification:**
  * Run `pnpm tsc --noEmit`.
  * Authenticate via Better Auth, check out multiple parts, upload dummy `.sldprt`, `.sldasm`, and `.stl` files, commit an atomic snapshot, and verify blobs stream directly to the live R2 dev bucket while the Cloudflare D1 manifest updates atomically.

---

## Sprint 2: 3D Visualization & State Machine (Weeks 3-4) — ✅ Completed
**Goal:** Bring the CAD files to life in the browser and automate print-readiness status.

* **Task 2.1: State Derivation Engine (Use Carbon 4)**
  * Write the API/domain logic (`evaluatePartReadiness`, `evaluateManifestReadiness`) to evaluate manifests and tag parts as `SYNCED`, `CAD_AHEAD`, `MESH_ONLY`, or `EMPTY`.
  * Honour `requires_mesh === false` (auto-set on `.sldasm` or manually toggled on reference `.step` parts) by ignoring the mesh slot and resolving directly to `SYNCED` when `cad_hash` exists.
  * Block `CAD_AHEAD` parts (`MISSING_MESH` / `STALE_MESH`) from print readiness and exclude `requires_mesh === false` parts (`NON_PRINTABLE_REFERENCE`) from Print Pack mesh queues.
* **Task 2.2: R3F WebGL Viewer (Use Neon 4)**
  * Build the persistent `<Canvas frameloop="demand">` component (`MeshViewer.tsx`) with explicit unmount and part-switch resource disposal (`disposeLoadedMesh` across geometries, materials, textures, and `MeshBVH` bounds trees).
  * Implement `STLLoader` and `ThreeMFLoader` (`src/client/lib/mesh-loader.ts`).
  * Calculate and display the bounding box (X, Y, Z mm) and automatic unit/scaling mismatch warnings (`detectMeshScaleWarning`) to catch meter/inch export errors.
* **Task 2.3: Assembly ZIP Streaming (Use Neon 4)**
  * Integrate `client-zip` (`src/client/lib/print-pack.ts` + `GET /api/projects/:projectId/print-pack`) so operators can download a verified Print Pack (all `requires_mesh === true` parts in `SYNCED` or `MESH_ONLY` state) as a `.zip` streamed directly from R2 presigned `GET` URLs without proxying through the Worker.
* **Gate / Verification:**
  * Use Antigravity `/browser` to open the viewer. Verify `frameloop="demand"` keeps GPU usage at 0% when idle.

---

## Sprint 3: The Geometric Diff Engine (Weeks 5-6) — ✅ Completed
**Goal:** Implement the killer feature—visualizing exact changes between revisions without a SolidWorks license.

* **Task 3.1: Web Worker Diff Architecture (Use Carbon 4)**
  * Create a dedicated Web Worker (`src/client/workers/diff.worker.ts` + `src/client/lib/diff-worker-client.ts`) and part revision/presign endpoints (`GET /api/projects/:projectId/parts/:partId/revisions` & `GET /api/projects/:projectId/parts/:partId/mesh-diff` in `src/worker/db/mesh-diff.ts`) to stream baseline/target meshes directly from R2 and offload heavy geometry processing from the UI thread.
  * Implement `BufferGeometryUtils.mergeVertices()` (`src/client/lib/diff-engine.ts`) to weld STL/3MF triangle soup into compact indexed vertex buffers.
  * Build `three-mesh-bvh` (`MeshBVH`) acceleration trees over the welded baseline and target meshes.
* **Task 3.2: Distance Querying & Heatmaps (Use Carbon 4)**
  * Execute allocation-free bidirectional `closestPointToPoint` signed-distance queries between baseline (`vA`) and target (`vB`).
  * Generate `Float32Array` vertex color maps (**Green** for added material, **Red** for recessed cut walls + z-fighting-free ghosted `vA` removed-volume overlay, **Grey** for unchanged surfaces within adjustable millimeter tolerance) and interactive `<Canvas frameloop="demand">` rendering (`src/client/components/DiffViewer.tsx`) with explicit worker termination and GPU resource disposal.
  * Use zero-copy Transferable Objects (`collectDiffTransferables`) to pass typed array `ArrayBuffer`s into and out of the Web Worker without freezing the browser.
* **Gate / Verification:**
  * Upload `v1.stl` and a modified `v2.stl`. Verify the visual diff renders accurately in under 3 seconds for a 500k triangle mesh.

---

## Sprint 4: Zero-Install Local Sync (Weeks 7-8) — ✅ Completed
**Goal:** Eliminate manual drag-and-drop for CAD designers.

* **Task 4.1: File System Access API (Use Neon 4)**
  * Implement Chrome/Edge `showDirectoryPicker()` (`src/client/lib/local-fs.ts` + `src/client/components/LocalSyncPanel.tsx`) to link a project to a local Windows folder with read/write permission validation.
  * Set up `FileSystemObserver` paired with a lightweight `FileSystemDirectoryHandle` `(name, size, lastModified)` metadata polling fallback and debounced `Ctrl+S` stabilization to detect local saves cleanly.
* **Task 4.2: SolidWorks Noise Filtering (Use Carbon 4)**
  * Write shared & watcher ignore logic (`classifySyncNoiseFile`, `classifyLocalDirectoryEntry` in `src/shared/schemas.ts` + two-tier `(size, lastModified) -> sha256` hash cache in `local-fs.ts`) to actively filter out `~$*.sldprt` / `~$*.sldasm` lock files, SolidWorks backup/journal files, `Thumbs.db`/preview thumbnail sidecars, transient 0-byte mid-save truncations, and no-op timestamp touches whose `SHA-256` matches `HEAD`.
* **Task 4.3: Sync Push/Pull (Use Neon 4)**
  * Map local files to the active project manifest (`1:1` canonical filenames with cardinality conflict detection, auto-marking `.sldasm` as `requires_mesh = false`) across both client reconciliation (`src/client/lib/local-sync.ts`) and Worker endpoints (`GET /api/projects/:projectId/sync/manifest`, `POST /api/projects/:projectId/sync/delta-plan`, and `POST /api/projects/:projectId/sync/presign-pull` in `src/worker/db/local-sync.ts`).
  * Enable multi-part atomic sync push (only uploading modified `SHA-256` hashes to R2 before committing an atomic `db.batch()` snapshot) and sync pull (streaming missing blobs directly from R2 presigned `GET` URLs to their exact canonical filenames on disk).
* **Gate / Verification:**
  * Vitest unit/integration suites + E2E Playwright test (`pnpm run test:e2e`) simulating local file changes, SolidWorks `~$*` lock noise, Sync Push delta commits, and canonical Sync Pull downloads.