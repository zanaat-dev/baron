import { BaronError, type PortName } from '@zanaat/baron-core';
import type { Env, TransportHooks } from './index.js';

/** A port was asked to work with a credential key it needs still unset. */
export const CREDENTIALS_MISSING = 'CREDENTIALS_MISSING';

/** The keys among `keys` with no value in `env`; empty counts as unset, as in mergeCredentials. */
export function missingCredentials(keys: readonly string[], env: Env): string[] {
  return keys.filter((key) => {
    const value = env[key];
    return value === undefined || value.length === 0;
  });
}

/** Which binding a gate guards, for the message and the error's details. */
export interface GateTarget {
  readonly provider: string;
  readonly port: PortName;
}

function missingError(
  target: GateTarget,
  missing: readonly string[],
  hooks: TransportHooks | undefined,
): BaronError {
  const looked =
    hooks?.credentialsLocation !== undefined
      ? `the environment and ${hooks.credentialsLocation}`
      : 'the environment';
  const remedy =
    hooks?.reloadCredentials !== undefined
      ? 'Add them there; they are read again on the next call, so no restart is needed.'
      : 'Set them and restart: credentials are read once, when the process starts.';
  return new BaronError(
    `The ${target.provider} ${target.port} port needs ${missing.join(', ')}, which ` +
      `${missing.length === 1 ? 'is' : 'are'} not set (looked in ${looked}). ${remedy}`,
    CREDENTIALS_MISSING,
    {
      provider: target.provider,
      port: target.port,
      missing: [...missing],
      ...(hooks?.credentialsLocation !== undefined ? { looked: hooks.credentialsLocation } : {}),
    },
  );
}

/**
 * Build a transport from `env`, refusing every call while a key it needs is unset.
 *
 * The port is still built, rather than the build throwing, so a server whose credentials are
 * incomplete starts and answers each call with what is missing — a server that refuses to start says
 * nothing to the agent at all. A gated call reads the credentials again first (when the installation
 * can), so a credentials file written after start takes effect on the next call.
 *
 * The transport is created once up front either way: its shape tells the core which optional methods
 * the provider has (an absent one is a capability gap), and building one makes no request.
 */
export function credentialGated<T extends object>(
  target: GateTarget,
  keys: readonly string[],
  env: Env,
  create: (env: Env) => T,
  hooks?: TransportHooks,
): T {
  const shape = create(env);
  if (missingCredentials(keys, env).length === 0) return shape;

  let live: T | undefined;
  const resolve = (): T => {
    if (live !== undefined) return live;
    const current = hooks?.reloadCredentials?.() ?? env;
    const missing = missingCredentials(keys, current);
    if (missing.length > 0) throw missingError(target, missing, hooks);
    live = create(current);
    return live;
  };

  return new Proxy(shape, {
    get(base, property, receiver) {
      const value: unknown = Reflect.get(base, property, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const transport = resolve() as Record<PropertyKey, (...a: unknown[]) => unknown>;
        return transport[property]?.(...args);
      };
    },
  });
}
