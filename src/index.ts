import { writeSync } from 'node:fs';
import { inspect } from 'node:util';

import { wsIoClient } from '@/constants/ws.io-client';
import {
    gracefulExit,
    isShuttingDown,
} from '@/graceful-exit';

// Constants/Variables
let stopModules: (() => Promise<void>) | undefined;

// Functions
function handleFatalError(error: unknown) {
    try {
        writeSync(process.stderr.fd, `Service failed: ${inspect(error)}\n`);
    } finally {
        process.exit(1);
    }
}

// Register events and signals
process.once('SIGINT', () => void gracefulExit(stopModules));
process.once('SIGTERM', () => void gracefulExit(stopModules));
process.once('SIGUSR2', () => void gracefulExit(stopModules));
process.once('uncaughtException', handleFatalError);
process.once('unhandledRejection', handleFatalError);

// Start
try {
    await (async () => {
        if (isShuttingDown()) return;
        await wsIoClient.connect();
        if (isShuttingDown()) return;
        const mainModule = await import('@/modules/main');
        stopModules = mainModule.stopModules;
        if (isShuttingDown()) return;
        await mainModule.startModules();
    })();
} catch (error) {
    // Close already opened connections before exiting; the container restarts the service.
    writeSync(process.stderr.fd, `Service startup failed: ${inspect(error)}\n`);
    process.exitCode = 1;
    await gracefulExit(stopModules);
}
