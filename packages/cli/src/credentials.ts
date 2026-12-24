import {
  type CredentialsStore,
  type Env,
  type TransportHooks,
  createCredentialsHooks,
  locateCredentials,
  mergeCredentials,
  withRenewedCredentials,
} from '@zanaat/baron-providers';
import type { FileSystem } from './ports.js';

/** The project's credentials file, through the CLI's own file system so a test sees every write. */
export function credentialsStore(fs: FileSystem, root: string): CredentialsStore {
  const shared = fs.credentialsStore?.(root);
  if (shared !== undefined) return shared;
  const path = () => locateCredentials(root, (p) => fs.read(p));
  return {
    location: path(),
    read: () => fs.read(path()),
    write: (text) => fs.write(path(), text),
    exclusively: (task) => task(),
  };
}

export interface LoadedCredentials {
  /** The process environment over the credentials file, with an expiring sign-in renewed. */
  readonly env: Env;
  readonly hooks: TransportHooks;
}

/** What a command needs to talk to a provider. `processEnv` is the environment alone. */
export async function loadCredentials(
  fs: FileSystem,
  root: string,
  processEnv: Env,
): Promise<LoadedCredentials> {
  const store = credentialsStore(fs, root);
  const hooks = createCredentialsHooks(store, processEnv);
  const env = await withRenewedCredentials(mergeCredentials(processEnv, store.read()), hooks);
  return { env, hooks };
}
