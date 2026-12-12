# Git-for-CAD (Open-Source CAD-to-Print PDM)

Git-for-CAD is a self-hostable, content-addressed version control system built specifically for multi-part mechanical engineering and 3D printing workflows.

It solves the "WhatsApp patch problem" where teams building assemblies in SolidWorks lose track of which `.sldprt` files changed, forget to export updated `.stl` meshes, and accidentally manufacture outdated revisions. Unlike Git—which fails on binary merge conflicts and lacks native 3D awareness—Git-for-CAD treats CAD as source and Mesh as build artifact, providing atomic file locking, multi-part atomic snapshots, exact mesh derivation states, and in-browser 3D geometric diffing.

## The Problem
* **Binary Merge Failures:** Plain Git cannot merge two `.sldprt` files. Parallel edits destroy work.
* **Source-to-Mesh Drift:** Designers iterate on a `.sldprt` but forget to export the `.stl`. The print operator unknowingly slices the stale mesh.
* **Broken Assemblies:** Appending `_v2` to filenames breaks SolidWorks `.sldasm` internal references.
* **Visual Blindness:** Standard file storage cannot tell a print operator if a new `.stl` merely added a cosmetic fillet or shifted a mounting hole by 0.5mm.

## The Solution
Git-for-CAD replaces generic file syncing with a **Two-Slot State Machine** and **Content-Addressable Storage (CAS)**:
1. **Atomic Part Locking:** Designers "Check Out" parts with non-expiring locks so overnight surface modeling is never lost, paired with manual Force-Unlock for offline teammates.
2. **Atomic Multi-Part Commits:** Check out multiple parts across an assembly and commit them together in a single immutable project snapshot with one commit message.
3. **Two-Slot Pairing (`1:1` CAD-to-Mesh):** Every printable part tracks its CAD source (`.sldprt` or `.step`) and its printable mesh (`.3mf` or `.stl`), warning automatically when CAD is ahead of the mesh. Top-level assemblies (`.sldasm`) and off-the-shelf reference CAD (`requires_mesh = false`) bypass mesh requirements cleanly.
4. **Browser-Based 3D Diffing:** Visualizes exact material added (green) and removed (red) between revisions directly in the browser using WebGL and Bounding Volume Hierarchies (BVH).
5. **Zero-Duplicate Storage:** Files are stored by their SHA-256 hash. If an assembly has 15 parts and only 1 changes, the other 14 take up zero extra bytes on upload or storage.
6. **One-Click Print Packs:** Print operators download a dynamically generated `.zip` containing only the latest, verified-sync printable `.stl`/`.3mf` files (part quantities and build-plate duplication stay in Orca Slicer / Bambu Studio).

## Tech Stack
Engineered for zero-maintenance, near-zero-cost single-Worker deployment:
* **Frontend:** React 19, Vite, Tailwind CSS v4, shadcn/ui.
* **3D Engine:** React Three Fiber (`@react-three/fiber` >= 9.8, `frameloop="demand"`), `@react-three/drei`, Three.js (`STLLoader` & `3MFLoader`), `three-mesh-bvh`.
* **Client ZIP Streaming:** `client-zip` (streams verified printable meshes directly from R2 presigned `GET` URLs into a `.zip` archive in the browser).
* **API & Static Edge Hosting:** Hono (TypeScript + Zod RPC) + Cloudflare Workers Static Assets (same-origin SPA + `/api/*`, single `wrangler.toml`).
* **Authentication:** Better Auth on Cloudflare D1 (Email/Password & GitHub OAuth, with `admin` | `member` user roles).
* **Database & Ledger:** Cloudflare D1 (SQLite) with Drizzle ORM, D1 Session Bookmarks (`x-d1-bookmark`), optimistic compare-and-swap locking (`meta.changes === 1`), and atomic `db.batch()` commits.
* **Blob Storage:** Cloudflare R2 via `aws4fetch` presigned `PUT`/`GET` URLs (files stream directly between browser and R2 under `blobs/<sha256>`).

## Shipped Features (Sprints 1–4)
* **Content-Addressable PDM Vault:** Browser-side Web Crypto `SHA-256` hashing, R2 blob deduplication ledger, and immutable multi-part revision snapshots (`v1`, `v2`, …) with historical time-travel inspection.
* **Non-Expiring Locks & Force-Unlock:** Optimistic CAS single- and multi-part check-outs that never auto-expire overnight, paired with explicit manual **Force-Unlock** (`expectedLockVersion` guarded).
* **Manifest State Derivation Engine:** Evaluates every part into `SYNCED`, `CAD_AHEAD` (`MISSING_MESH` or `STALE_MESH`), `MESH_ONLY`, or `EMPTY`, automatically setting `requires_mesh = false` on `.sldasm` assemblies and allowing manual toggles for off-the-shelf reference `.step` parts.
* **On-Demand WebGL 3D Mesh Inspector:** Persistent `<Canvas frameloop="demand">` viewer supporting `.stl` and `.3mf` meshes with `MeshBVH` bounds trees, `X × Y × Z mm` bounding-box inspection, automatic unit/scaling mismatch warnings (meters/inches vs. millimeters), wireframe/grid toggles, and explicit GPU resource disposal on part switch/unmount.
* **Web Worker 3D Geometric Diff Engine:** Compares any two mesh revisions (`vA` vs. `vB`) in a dedicated Web Worker using `BufferGeometryUtils.mergeVertices()`, `three-mesh-bvh` (`MeshBVH`) bidirectional `closestPointToPoint` signed-distance queries, zero-copy Transferable Object `Float32Array` heatmaps (**Green** = added material, **Red** = removed/recessed material + ghosted `vA` removed volume overlay, **Grey** = unchanged within adjustable `mm` tolerance), and sub-3-second processing on 500k-triangle meshes.
* **Verified Print Pack `.zip` Streaming:** One-click assembly download (`GET /api/projects/:id/print-pack` + `client-zip`) that includes only verified `SYNCED` and `MESH_ONLY` printable meshes (`requires_mesh === true`), automatically withholding `CAD_AHEAD` parts and excluding non-printable assemblies/reference CAD without proxying binaries through the Worker.
* **Zero-Install Local Folder Sync (Chrome / Edge File System Access API):** Link an assembly vault directly to a local Windows CAD directory via `showDirectoryPicker()`. Live `FileSystemObserver` + metadata polling detects local `Ctrl+S` saves automatically, filters out SolidWorks `~$*` temp lock files, `Thumbs.db`/preview thumbnail noise, and no-op timestamp touches via cached `SHA-256` verification, and supports one-click **Sync Push** (uploading only modified `SHA-256` blobs and committing an atomic snapshot) and **Sync Pull** (streaming missing remote CAD/Mesh blobs directly from R2 to their exact canonical filenames on disk).

## Local Development & Verification

1. **Install dependencies:**
   ```bash
   pnpm install
   ```
2. **Configure environment secrets:**
   Copy `.dev.vars.example` to `.dev.vars` and set `BETTER_AUTH_SECRET` along with live Cloudflare R2 Dev bucket S3 credentials (`R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`).
3. **Apply local D1 schema migrations:**
   ```bash
   pnpm run db:migrate:local
   ```
4. **Start the single-origin Vite + Cloudflare Worker dev server:**
   ```bash
   pnpm run dev
   ```
5. **Run unit/integration tests, Playwright E2E tests, typechecks, and production build:**
   ```bash
   pnpm test
   pnpm run test:e2e
   pnpm run typecheck
   pnpm run build
   ```

## License
* **Apache 2.0** — see [LICENSE](LICENSE).