import { logger } from '@/libs/logger';
import type { ServiceModule } from '@/libs/service-module';
import { runCleanups } from '@/libs/service-module';

import { emailModule } from './email';
import { jobOutboxEventPublisherModule } from './job-outbox-event-publisher';
import { smsModule } from './sms';

// Constants/Variables
// The publisher starts last so queued jobs always have workers.
const modules: ServiceModule[] = [
    emailModule,
    smsModule,
    jobOutboxEventPublisherModule,
];

const lifecycleController = new AbortController();
const startedModules: ServiceModule[] = [];
let startPromise: Promise<void> | undefined;

export async function startModules() {
    // A failed start is cleaned up by the caller's graceful exit, which bounds cleanup with its timeout.
    return await (startPromise ??= (async () => {
        for (const module of modules) {
            lifecycleController.signal.throwIfAborted();
            logger.info(`Starting module: ${module.name}`);
            // Added before start so a partial start is still cleaned up.
            startedModules.push(module);
            await module.start(lifecycleController.signal);
        }

        logger.success('All modules started');
    })());
}

export async function stopModules() {
    lifecycleController.abort(new Error('Service stopping'));
    await startPromise?.catch(() => {
        // A failed start is reported by its caller; started modules are still stopped below.
    });

    await stopStartedModules();
}

// Functions
async function stopStartedModules() {
    const modulesToStop = startedModules.toReversed();
    startedModules.length = 0;
    await runCleanups(
        'Module',
        modulesToStop.map((module) => async () => {
            logger.info(`Stopping module: ${module.name}`);
            await module.stop();
        }),
    );
}
