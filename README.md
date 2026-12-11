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
* **3D Engine:** React Three Fiber (R3F), `three-mesh-bvh` (running in Web Workers).
* **API & Static Edge Hosting:** Hono (TypeScript) + Cloudflare Workers Static Assets (same-origin SPA + `/api`, single `wrangler.toml`).
* **Authentication:** Better Auth on Cloudflare D1 (Email/Password & GitHub OAuth).
* **Database & Ledger:** Cloudflare D1 (SQLite) with Drizzle ORM.
* **Blob Storage:** Cloudflare R2 via `aws4fetch` presigned URLs (files stream directly between browser and R2).

## License
* **Apache 2.0** — see [LICENSE](LICENSE).