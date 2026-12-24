import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { BaronError } from '@zanaat/baron-core';

export const CREDENTIALS_BUSY = 'CREDENTIALS_BUSY';
export const CREDENTIALS_NOT_WRITABLE = 'CREDENTIALS_NOT_WRITABLE';

/**
 * A lock older than this was left by a process that died. Longer than any holder keeps one: the
 * work done under it is a single request that times out well before.
 */
const STALE_MS = 30_000;
/** Longer than STALE_MS, so a waiter outlives a dead holder instead of failing beside it. */
const WAIT_MS = 45_000;
const POLL_MS = 50;
/** How long a refusal to create the lock, with no lock there, is taken for a passing one. */
const REFUSED_MS = 1_000;

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

function removeStale(lockPath: string): void {
  try {
    if (Date.now() - statSync(lockPath).mtimeMs > STALE_MS) rmSync(lockPath, { force: true });
  } catch {
    // Released between the failed attempt and this look; the next attempt finds out.
  }
}

/**
 * Run `task` while holding `lockPath`, a file only one process at a time can create. For work that
 * must not happen twice across every process sharing the file beside it, on any machine or container
 * that mounts it, which is why the lock is a file there and not in the system's temp directory.
 */
export async function withFileLock<T>(lockPath: string, task: () => Promise<T>): Promise<T> {
  const id = randomUUID();
  const started = Date.now();
  for (;;) {
    try {
      writeFileSync(lockPath, id, { flag: 'wx' });
      break;
    } catch (error) {
      const waited = Date.now() - started;
      // Windows answers EPERM for a moment while a released lock is being deleted, so a refusal is
      // final only when it persists with no lock there: the directory cannot be written.
      const held = codeOf(error) === 'EEXIST' || existsSync(lockPath);
      if (waited > (held ? WAIT_MS : REFUSED_MS)) {
        throw new BaronError(
          held
            ? `Another Baron process is still updating the credentials (${lockPath}). Try again; if none is running, delete that file.`
            : `Cannot update the credentials: ${lockPath} could not be created (${codeOf(error) ?? String(error)}).`,
          held ? CREDENTIALS_BUSY : CREDENTIALS_NOT_WRITABLE,
        );
      }
    }
    removeStale(lockPath);
    await sleep(POLL_MS);
  }
  try {
    return await task();
  } finally {
    try {
      // Only our own: if this process was suspended past STALE_MS, someone else may hold it by now.
      if (readFileSync(lockPath, 'utf8') === id) rmSync(lockPath, { force: true });
    } catch {
      // Already gone.
    }
  }
}
