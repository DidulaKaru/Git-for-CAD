/**
 * Optimistic Compare-and-Swap (CAS) Part Locking & Manual Force-Unlock for Cloudflare D1.
 *
 * Hard Invariants (AGENTS.md Rule 1):
 * 1. D1 does NOT support `SELECT ... FOR UPDATE`. Every lock mutation MUST use an
 *    optimistic compare-and-swap `UPDATE` query.
 * 2. Every single-row lock mutation MUST explicitly assert `result.meta.changes === 1`
 *    (and multi-part lock acquisition asserts exact row match atomically), because D1
 *    returns `success: true` even when `WHERE` matched 0 rows during a lock race.
 * 3. Locks NEVER auto-expire. Stale locks are broken only via explicit `forceUnlockPart`.
 */

export class LockConflictError extends Error {
  public readonly status = 409 as const;
  constructor(message: string) {
    super(message);
    this.name = 'LockConflictError';
  }
}

export class LockNotFoundError extends Error {
  public readonly status = 404 as const;
  constructor(message: string) {
    super(message);
    this.name = 'LockNotFoundError';
  }
}

/**
 * Ensures every requested `partId` in the project has its 1:1 `locks` row initialized.
 * Safe to call idempotently (`INSERT OR IGNORE`).
 */
export async function ensureLockRowsExist(
  d1: D1Database,
  projectId: string,
  partIds: string[],
): Promise<void> {
  if (partIds.length === 0) return;
  const statements = partIds.map((partId) =>
    d1
      .prepare(
        `INSERT OR IGNORE INTO locks (part_id, project_id, locked_by_id, locked_at, note, lock_version)
         SELECT id, project_id, NULL, NULL, NULL, 0 FROM parts WHERE id = ?1 AND project_id = ?2`,
      )
      .bind(partId, projectId),
  );
  await d1.batch(statements);
}

/**
 * Acquires a non-expiring check-out lock on a single part using an optimistic
 * compare-and-swap `UPDATE` and asserts `result.meta.changes === 1`.
 */
export async function acquireSinglePartLock(
  d1: D1Database,
  params: {
    projectId: string;
    partId: string;
    userId: string;
    note?: string | null;
  },
): Promise<void> {
  await ensureLockRowsExist(d1, params.projectId, [params.partId]);

  const now = Date.now();
  const result = await d1
    .prepare(
      `UPDATE locks
       SET locked_by_id = ?1,
           locked_at = ?2,
           note = ?3,
           lock_version = lock_version + 1
       WHERE part_id = ?4
         AND project_id = ?5
         AND (locked_by_id IS NULL OR locked_by_id = ?1)`,
    )
    .bind(params.userId, now, params.note ?? null, params.partId, params.projectId)
    .run();

  if (result.meta.changes !== 1) {
    const existing = await d1
      .prepare(
        `SELECT l.locked_by_id, u.name AS locked_by_name, p.part_slug
         FROM locks l
         JOIN parts p ON p.id = l.part_id
         LEFT JOIN users u ON u.id = l.locked_by_id
         WHERE l.part_id = ?1 AND l.project_id = ?2`,
      )
      .bind(params.partId, params.projectId)
      .first<{ locked_by_id: string | null; locked_by_name: string | null; part_slug: string }>();

    if (!existing) {
      throw new LockNotFoundError(`Part ${params.partId} does not exist in this project.`);
    }

    throw new LockConflictError(
      `Part "${existing.part_slug}" is already checked out by ${existing.locked_by_name ?? 'another teammate'}.`,
    );
  }
}

/**
 * Acquires non-expiring check-out locks across 1 or more parts atomically.
 * - For 1 part, delegates directly to `acquireSinglePartLock` (`result.meta.changes === 1`).
 * - For N parts, executes a single atomic CAS `UPDATE` guarded by an exact available-count
 *   subquery so either ALL N parts are locked (`result.meta.changes === N`) or 0 rows mutate.
 */
export async function acquirePartLocks(
  d1: D1Database,
  params: {
    projectId: string;
    partIds: string[];
    userId: string;
    note?: string | null;
  },
): Promise<void> {
  const uniquePartIds = Array.from(new Set(params.partIds));
  if (uniquePartIds.length === 0) return;

  if (uniquePartIds.length === 1) {
    await acquireSinglePartLock(d1, {
      projectId: params.projectId,
      partId: uniquePartIds[0],
      userId: params.userId,
      note: params.note,
    });
    return;
  }

  await ensureLockRowsExist(d1, params.projectId, uniquePartIds);

  const now = Date.now();
  const placeholders = uniquePartIds.map((_, i) => `?${i + 6}`).join(', ');

  const sql = `
    UPDATE locks
    SET locked_by_id = ?1,
        locked_at = ?2,
        note = ?3,
        lock_version = lock_version + 1
    WHERE project_id = ?4
      AND part_id IN (${placeholders})
      AND (locked_by_id IS NULL OR locked_by_id = ?1)
      AND (
        SELECT COUNT(*)
        FROM locks
        WHERE project_id = ?4
          AND part_id IN (${placeholders})
          AND (locked_by_id IS NULL OR locked_by_id = ?1)
      ) = ?5
  `;

  const result = await d1
    .prepare(sql)
    .bind(
      params.userId,
      now,
      params.note ?? null,
      params.projectId,
      uniquePartIds.length,
      ...uniquePartIds,
    )
    .run();

  if (result.meta.changes !== uniquePartIds.length) {
    const conflicts = await d1
      .prepare(
        `SELECT p.part_slug, u.name AS locked_by_name
         FROM locks l
         JOIN parts p ON p.id = l.part_id
         LEFT JOIN users u ON u.id = l.locked_by_id
         WHERE l.project_id = ?1
           AND l.part_id IN (${ uniquePartIds.map((_, i) => `?${i + 2}`).join(', ') })
           AND l.locked_by_id IS NOT NULL
           AND l.locked_by_id != ?${uniquePartIds.length + 2}`,
      )
      .bind(params.projectId, ...uniquePartIds, params.userId)
      .all<{ part_slug: string; locked_by_name: string | null }>();

    if (conflicts.results.length > 0) {
      const summary = conflicts.results
        .map((c) => `"${c.part_slug}" (${c.locked_by_name ?? 'locked'})`)
        .join(', ');
      throw new LockConflictError(`Cannot check out selection; already locked: ${summary}`);
    }

    throw new LockNotFoundError('One or more selected parts could not be found in this project.');
  }
}

/**
 * Releases a check-out lock held by the current lock owner.
 * Strictly asserts `result.meta.changes === 1`.
 */
export async function releasePartLock(
  d1: D1Database,
  params: {
    projectId: string;
    partId: string;
    userId: string;
  },
): Promise<void> {
  const result = await d1
    .prepare(
      `UPDATE locks
       SET locked_by_id = NULL,
           locked_at = NULL,
           note = NULL,
           lock_version = lock_version + 1
       WHERE part_id = ?1
         AND project_id = ?2
         AND locked_by_id = ?3`,
    )
    .bind(params.partId, params.projectId, params.userId)
    .run();

  if (result.meta.changes !== 1) {
    throw new LockConflictError(
      'Could not release lock: you do not currently hold the check-out lock on this part.',
    );
  }
}

/**
 * Manual Force-Unlock action (Rule 1: breaks a stale lock when a teammate goes offline/on vacation).
 * Uses an optimistic compare-and-swap `UPDATE` (with optional `expectedLockVersion` guard)
 * and strictly asserts `result.meta.changes === 1`.
 */
export async function forceUnlockPart(
  d1: D1Database,
  params: {
    projectId: string;
    partId: string;
    expectedLockVersion?: number;
  },
): Promise<void> {
  const hasVersionGuard = typeof params.expectedLockVersion === 'number';
  const query = hasVersionGuard
    ? d1
        .prepare(
          `UPDATE locks
           SET locked_by_id = NULL,
               locked_at = NULL,
               note = NULL,
               lock_version = lock_version + 1
           WHERE part_id = ?1
             AND project_id = ?2
             AND locked_by_id IS NOT NULL
             AND lock_version = ?3`,
        )
        .bind(params.partId, params.projectId, params.expectedLockVersion)
    : d1
        .prepare(
          `UPDATE locks
           SET locked_by_id = NULL,
               locked_at = NULL,
               note = NULL,
               lock_version = lock_version + 1
           WHERE part_id = ?1
             AND project_id = ?2
             AND locked_by_id IS NOT NULL`,
        )
        .bind(params.partId, params.projectId);

  const result = await query.run();

  if (result.meta.changes !== 1) {
    throw new LockConflictError(
      'Force-unlock failed: the lock was already released or changed concurrently.',
    );
  }
}
