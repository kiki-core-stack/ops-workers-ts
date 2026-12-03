import type { Promisable } from 'type-fest';

/**
 * `stop` must be safe after a partial or skipped `start`, and throws when any cleanup fails.
 */
export interface ServiceModule {
    readonly name: string;
    start: (signal: AbortSignal) => Promise<void>;
    stop: () => Promise<void>;
}

/**
 * Rejects with the abort reason once `signal` aborts, so startup waits do not block shutdown.
 */
export async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal) {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
        return await Promise.race([
            promise,
            aborted.promise,
        ]);
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

/**
 * Runs every cleanup even when earlier ones fail.
 */
export async function runCleanups(name: string, cleanups: Array<() => Promisable<unknown>>) {
    const errors: unknown[] = [];
    for (const cleanup of cleanups) {
        try {
            await cleanup();
        } catch (error) {
            errors.push(error);
        }
    }

    if (errors.length) throw new AggregateError(errors, `${name} cleanup failed`);
}
