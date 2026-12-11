import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

// ============================================================================
// 1. Better Auth Core Schema (Cloudflare D1 / SQLite)
// ============================================================================

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
  image: text('image'),
  role: text('role', { enum: ['admin', 'member'] }).notNull().default('member'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (table) => [index('sessions_user_id_idx').on(table.userId)],
);

export const accounts = sqliteTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp_ms' }),
    refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp_ms' }),
    scope: text('scope'),
    password: text('password'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('accounts_user_id_idx').on(table.userId)],
);

export const verifications = sqliteTable('verifications', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }),
});

// ============================================================================
// 2. Content-Addressable Blob Ledger (R2 keys: `blobs/<sha256>`)
// ============================================================================

export const blobs = sqliteTable('blobs', {
  sha256: text('sha256').primaryKey(),
  sizeBytes: integer('size_bytes').notNull(),
  contentType: text('content_type').notNull().default('application/octet-stream'),
  extension: text('extension').notNull(),
  status: text('status', { enum: ['pending', 'uploaded'] }).notNull().default('pending'),
  uploadedById: text('uploaded_by_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
});

// ============================================================================
// 3. PDM Vault Tables: Projects, Logical Parts, Snapshots, Manifests & Locks
// ============================================================================

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  latestSnapshotId: text('latest_snapshot_id'),
  latestVersionNumber: integer('latest_version_number').notNull().default(0),
  createdById: text('created_by_id')
    .notNull()
    .references(() => users.id, { onDelete: 'restrict' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

/**
 * Strict 1 CAD = 1 Mesh cardinality per logical part (MVP).
 * - `partSlug` is the normalized logical identifier (e.g. `chassis`).
 * - `cadFilename` and `meshFilename` preserve exact canonical disk names
 *   (e.g. `Chassis.SLDPRT`, `Chassis.stl`) so SolidWorks `.sldasm` references never break.
 * - `requiresMesh` defaults to `true`, auto-sets to `false` for `.sldasm` assemblies,
 *   and can be manually toggled to `false` for non-printable reference CAD (`.step` motors).
 */
export const parts = sqliteTable(
  'parts',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    partSlug: text('part_slug').notNull(),
    cadFilename: text('cad_filename'),
    meshFilename: text('mesh_filename'),
    requiresMesh: integer('requires_mesh', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [
    uniqueIndex('parts_project_slug_unique').on(table.projectId, table.partSlug),
    index('parts_project_id_idx').on(table.projectId),
  ],
);

export const snapshots = sqliteTable(
  'snapshots',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    parentSnapshotId: text('parent_snapshot_id'),
    message: text('message').notNull(),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [
    uniqueIndex('snapshots_project_version_unique').on(table.projectId, table.versionNumber),
    index('snapshots_project_id_idx').on(table.projectId),
  ],
);

/**
 * Immutable manifest entry per part for a given snapshot (`vN`).
 * Unchanged parts carry forward their hashes and version numbers from `vN-1`.
 */
export const snapshotManifests = sqliteTable(
  'snapshot_manifests',
  {
    id: text('id').primaryKey(),
    snapshotId: text('snapshot_id')
      .notNull()
      .references(() => snapshots.id, { onDelete: 'cascade' }),
    partId: text('part_id')
      .notNull()
      .references(() => parts.id, { onDelete: 'cascade' }),
    cadHash: text('cad_hash').references(() => blobs.sha256, { onDelete: 'restrict' }),
    cadFilename: text('cad_filename'),
    cadVersion: integer('cad_version'),
    meshHash: text('mesh_hash').references(() => blobs.sha256, { onDelete: 'restrict' }),
    meshFilename: text('mesh_filename'),
    meshVersion: integer('mesh_version'),
    requiresMesh: integer('requires_mesh', { mode: 'boolean' }).notNull().default(true),
  },
  (table) => [
    uniqueIndex('snapshot_manifests_snapshot_part_unique').on(table.snapshotId, table.partId),
    index('snapshot_manifests_snapshot_id_idx').on(table.snapshotId),
  ],
);

/**
 * 1:1 non-expiring check-out lock row per logical part.
 * Pre-created alongside each `parts` row (`lockedById = NULL`) so every lock
 * acquisition, owner release, and manual Force-Unlock executes as a pure
 * optimistic compare-and-swap `UPDATE` asserting `result.meta.changes === 1`.
 */
export const locks = sqliteTable(
  'locks',
  {
    partId: text('part_id')
      .primaryKey()
      .references(() => parts.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    lockedById: text('locked_by_id').references(() => users.id, { onDelete: 'set null' }),
    lockedAt: integer('locked_at', { mode: 'timestamp_ms' }),
    note: text('note'),
    lockVersion: integer('lock_version').notNull().default(0),
  },
  (table) => [index('locks_project_id_idx').on(table.projectId)],
);
