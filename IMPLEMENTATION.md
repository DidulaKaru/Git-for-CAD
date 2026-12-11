# Implementation & Sprint Plan

This document outlines the phased development roadmap for CADVault, utilizing the **Google Antigravity IDE** with **Gemini 4 Carbon** (Orchestrator/Architecture) and **Gemini 4 Neon** (Execution/Scaffolding).

## Workspace Rules (`AGENTS.md`)
Before beginning Sprint 1, establish these hard invariants in the repository root:
* **Stack:** Hono, Drizzle ORM, React 19, Vite, Tailwind v4, shadcn/ui.
* **Database:** Cloudflare D1. Use D1 session bookmarks for read-your-own-writes consistency.
* **Lock Writes:** Always verify `meta.changes === 1` on D1 lock updates to prevent race conditions.
* **File Storage:** Never proxy binary CAD files through the API. Use Cloudflare R2 presigned URLs (`aws4fetch`) for `PUT` and `GET`.
* **3D Viewer:** Use `@react-three/fiber` >= 9.8.0. The `<Canvas>` must use `frameloop="demand"`. Explicitly call `dispose()` on all geometries/materials on unmount.

---

## Sprint 1: Core PDM Vault & Architecture (Weeks 1-2)
**Goal:** Stand up the monorepo, database ledger, auth, and the core ability to securely upload/download content-addressed files.

* **Task 1.1: Database Schema (Use Carbon 4)**
  * Design the Drizzle schema: `projects`, `parts`, `snapshots` (versions), `snapshot_manifests` (maps part_id to cad_hash and mesh_hash), and `locks`.
  * Implement the D1 atomic compare-and-swap lock logic.
* **Task 1.2: API & Storage Plumbing (Use Neon 4)**
  * Scaffold the Hono RPC server and Zod schemas.
  * Implement `aws4fetch` for R2 presigned URL generation.
  * Write the browser-side SHA-256 hashing utility.
* **Task 1.3: Foundation UI (Use Neon 4)**
  * Scaffold the React 19 dashboard using `shadcn/ui`.
  * Build the Project view and the two-slot (CAD + Mesh) drag-and-drop upload zone.
* **Gate / Verification:**
  * Run `pnpm tsc --noEmit`.
  * Upload a dummy `.sldprt` and `.stl`. Verify the file streams directly to R2 and the PostgreSQL manifest updates correctly.

---

## Sprint 2: 3D Visualization & State Machine (Weeks 3-4)
**Goal:** Bring the CAD files to life in the browser and automate the print-readiness status.

* **Task 2.1: State Derivation Engine (Use Carbon 4)**
  * Write the API logic to evaluate the manifest and tag parts as `SYNCED`, `CAD_AHEAD`, or `MESH_ONLY`.
  * Prevent `CAD_AHEAD` parts from entering the print-pack queue.
* **Task 2.2: R3F WebGL Viewer (Use Neon 4)**
  * Build the persistent `<Canvas>` component.
  * Implement `STLLoader` and `ThreeMFLoader`.
  * Calculate and display the bounding box (X, Y, Z mm) to catch scaling errors.
* **Task 2.3: Assembly ZIP Streaming (Use Neon 4)**
  * Integrate `client-zip` to allow operators to download a complete project snapshot as a `.zip` without proxying through the Cloudflare Worker.
* **Gate / Verification:**
  * Use Antigravity `/browser` to open the viewer. Verify `frameloop="demand"` keeps GPU usage at 0% when idle.

---

## Sprint 3: The Geometric Diff Engine (Weeks 5-6)
**Goal:** Implement the killer feature—visualizing exact changes between revisions without a SolidWorks license.

* **Task 3.1: Web Worker Diff Architecture (Use Carbon 4)**
  * Create a Web Worker to offload heavy mesh processing from the UI thread.
  * Implement `BufferGeometryUtils.mergeVertices()` to optimize the STL triangle soup.
  * Build the `three-mesh-bvh` BVH over the baseline mesh.
* **Task 3.2: Distance Querying & Heatmaps (Use Carbon 4)**
  * Execute bidirectional `closestPointToPoint` queries.
  * Generate the `Float32Array` vertex color map (green for added, red for removed, grey for unchanged).
  * Use Transferable Objects to pass the buffers back to React without freezing the browser.
* **Gate / Verification:**
  * Upload `v1.stl` and a modified `v2.stl`. Verify the visual diff renders accurately in under 3 seconds for a 500k triangle mesh.

---

## Sprint 4: Zero-Install Local Sync (Weeks 7-8)
**Goal:** Eliminate manual drag-and-drop for the CAD designers.

* **Task 4.1: File System Access API (Use Neon 4)**
  * Implement Chrome/Edge `showDirectoryPicker()` to link a project to a local Windows folder.
  * Set up `FileSystemObserver` to listen for local `Ctrl+S` saves.
* **Task 4.2: SolidWorks Noise Filtering (Use Carbon 4)**
  * Write the ignore logic to actively filter out `~$*.sldprt` temp files and irrelevant thumbnail updates.
* **Task 4.3: Sync Push/Pull (Use Neon 4)**
  * Map local files to the active project manifest.
  * Enable one-click sync that only uploads modified hashes and downloads missing blobs, restoring files to their canonical names on disk.
* **Gate / Verification:**
  * E2E Playwright test simulating local file changes and verifying the API correctly identifies the delta.