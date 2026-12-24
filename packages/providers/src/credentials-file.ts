import {
  constants,
  accessSync,
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { BaronError } from '@zanaat/baron-core';
import { mergeCredentials, parseCredentials } from './credentials.js';
import { CREDENTIALS_NOT_WRITABLE, withFileLock } from './file-lock.js';
import type { Env, TransportHooks } from './index.js';
import { credentialsPath } from './paths.js';

/**
 * Apply a patch of `KEY=VALUE` entries to a credentials file's text, in place.
 *
 * A key already present is replaced on its own line; a new one is appended. Everything else —
 * comments, blank lines, the order a person put things in — is left exactly as it was, because
 * this file is the one a person edits by hand when something goes wrong, and a rewrite that
 * reorders it or drops their notes makes the next edit harder.
 */
export function upsertCredentials(text: string, patch: Readonly<Record<string, string>>): string {
  const pending = new Map(Object.entries(patch));
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const out = lines.map((line) => {
    const eq = line.indexOf('=');
    if (line.trimStart().startsWith('#') || eq === -1) return line;
    const key = line.slice(0, eq).trim();
    const value = patch[key];
    if (value === undefined) return line;
    // Every line that sets the key, not the first: the last one wins when the file is read.
    pending.delete(key);
    return `${key}=${value}`;
  });
  // A trailing newline is the convention; make sure appended keys land on their own lines.
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  for (const [key, value] of pending) out.push(`${key}=${value}`);
  return `${out.join('\n')}\n`;
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The main checkout of the git worktree at `root`, or undefined when `root` is not a linked
 * worktree. Read from the files git keeps rather than by running git, which may not be installed
 * where the server runs: a linked worktree's `.git` is a file naming its own git directory, and
 * `commondir` in there leads to the shared one.
 */
function mainCheckoutOf(
  root: string,
  read: (path: string) => string | undefined,
): string | undefined {
  const gitDir = /^gitdir:\s*(.+)$/m.exec(read(`${root}/.git`) ?? '')?.[1]?.trim();
  if (gitDir === undefined) return undefined;
  const ownGitDir = resolve(root, gitDir);
  const common = read(`${ownGitDir}/commondir`)?.trim();
  if (common === undefined || common.length === 0) return undefined;
  const sharedGitDir = resolve(ownGitDir, common);
  // A bare repository has no checkout beside its git directory.
  return basename(sharedGitDir) === '.git' ? dirname(sharedGitDir) : undefined;
}

/**
 * Where the credentials of the project at `root` are: its own file, or, in a git worktree that has
 * none, the main checkout's.
 *
 * The file is gitignored, so a new worktree starts without one, and copying it over is no longer
 * harmless: a browser sign-in is renewed with a token that works once, so the first copy to renew
 * signs every other copy out.
 */
export function locateCredentials(
  root: string,
  read: (path: string) => string | undefined = readIfPresent,
): string {
  const readable = (path: string): string | undefined => {
    try {
      return read(path);
    } catch {
      return undefined; // `.git` is a directory in a main checkout.
    }
  };
  const own = credentialsPath(root);
  if (readable(own) !== undefined) return own;
  const main = mainCheckoutOf(root, readable);
  if (main === undefined) return own;
  const shared = credentialsPath(main);
  return readable(shared) !== undefined ? shared : own;
}

/** The credentials file of one installation, as the hooks use it. */
export interface CredentialsStore {
  /** Named in messages. */
  readonly location: string;
  read(): string | undefined;
  write(text: string): void;
  /** Run `task` while no other process sharing the file is in one of these. */
  exclusively<T>(task: () => Promise<T>): Promise<T>;
}

/**
 * Replace a file's content without a moment in which it is empty. Truncating first, as
 * `writeFileSync` does, lets a process that starts just then read no credentials at all; and a
 * temporary file renamed over it would leave tokens under a name no `.gitignore` covers if the
 * process died in between.
 */
function overwrite(path: string, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  const file = openSync(path, 'r+');
  try {
    writeSync(file, bytes, 0, bytes.length, 0);
    ftruncateSync(file, bytes.length);
  } finally {
    closeSync(file);
  }
}

export function createCredentialsFileStore(root: string): CredentialsStore {
  // Located on each use: a worktree that shares the main checkout's file may get its own later.
  const path = () => locateCredentials(root);
  return {
    location: path(),
    read: () => readIfPresent(path()),
    write(text) {
      const target = path();
      if (readIfPresent(target) !== undefined) {
        overwrite(target, text);
        return;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, 'utf8');
    },
    async exclusively(task) {
      const target = path();
      if (readIfPresent(target) === undefined) return task();
      // Through a link to the file itself, so two routes to one file meet at one lock.
      const file = realpathSync(target);
      return withFileLock(`${file}.lock`, async () => {
        // Before the task, not after: it may use up a token whose replacement could not be saved.
        try {
          accessSync(file, constants.W_OK);
        } catch {
          throw new BaronError(
            `The sign-in stored in ${file} has to be renewed, and that file is read-only. Make it writable, or use a token that does not expire.`,
            CREDENTIALS_NOT_WRITABLE,
          );
        }
        return task();
      });
    },
  };
}

/**
 * The hooks an installation hands its transports: rotated tokens go back into the gitignored file
 * `baron init` wrote them to. Without it a browser sign-in whose refresh token rotates on every use
 * is good for exactly one process.
 *
 * Given the process environment, the credentials can also be read again, the environment overlaid on
 * the file as it is now, so a port missing a key picks up a file written after start.
 */
export function createCredentialsHooks(store: CredentialsStore, env?: Env): TransportHooks {
  const inEffect = (): Env => mergeCredentials(env ?? {}, store.read());
  return {
    credentialsLocation: store.location,
    ...(env !== undefined ? { reloadCredentials: inEffect } : {}),
    persistCredentials(patch) {
      store.write(upsertCredentials(store.read() ?? '', patch));
    },
    updateCredentials: (change) =>
      store.exclusively(async () => {
        const patch = await change(parseCredentials(store.read() ?? ''));
        // Read again: the change may have taken a while, and only its own keys are its to write.
        if (patch !== undefined) store.write(upsertCredentials(store.read() ?? '', patch));
        return inEffect();
      }),
  };
}

/** {@link createCredentialsHooks} over the project's real credentials file. */
export function createCredentialsFileHooks(root: string, env?: Env): TransportHooks {
  return createCredentialsHooks(createCredentialsFileStore(root), env);
}
