import { SendRecordStatus } from '@kcs-project/pack/constants/send-record';
import { createLogger } from '@kikiutils/shared/logger';
import { Queue } from 'bullmq';
import type {
    ClientSession,
    QueryFilter,
    Types,
} from 'mongoose';

import { createBullMqOptions } from '@/libs/bullmq';
import { BullMqWorkerGroup } from '@/libs/bullmq/worker-group';
import type { ServiceModule } from '@/libs/service-module';
import {
    raceAbort,
    runCleanups,
} from '@/libs/service-module';

import { createSendRecordReconciler } from './reconciler';
import type {
    SendChannelContext,
    SendChannelOptions,
    SendProviderDocType,
    SendRecordDocType,
} from './types';
import { createSendJobWorker } from './worker';
import type { SendJobData } from './worker';

export interface SendChannelModule extends ServiceModule {
    enqueue: (data: SendJobData) => Promise<void>;
    /**
     * Settles the record of an outbox event that will never be published.
     */
    markPublishFailed: (recordId: Types.ObjectId, failureReason: string, session: ClientSession) => Promise<boolean>;
}

/**
 * Email and SMS share this module; a channel whose sending flow diverges should copy it rather than grow its options.
 */
export function createSendChannelModule<P extends SendProviderDocType, L extends { _id: Types.ObjectId }, R extends SendRecordDocType>(
    options: SendChannelOptions<P, L, R>,
): SendChannelModule {
    const context: SendChannelContext<P, L, R> = {
        logger: createLogger({ prefix: `[module: ${options.name}]` }),
        options,
        queueName: `${options.name}SendJob`,
    };

    const { sendRecordModel } = options;
    const queue = new Queue<SendJobData, void>(
        context.queueName,
        {
            defaultJobOptions: {
                attempts: 5,
                backoff: {
                    delay: 1000,
                    type: 'exponential',
                },
                removeOnComplete: {
                    age: 60 * 60 * 24,
                    count: 1000,
                },
                removeOnFail: {
                    age: 60 * 60 * 24 * 7,
                    count: 1000,
                },
            },
            ...createBullMqOptions(context.queueName),
        },
    );

    queue.on('error', (error) => void context.logger.error('Send job queue error:', error));
    const reconciler = createSendRecordReconciler(context, queue);
    const workerGroup = new BullMqWorkerGroup(context.logger);

    async function settleRecord(recordId: Types.ObjectId, from: SendRecordStatus, to: SendRecordStatus, failureReason: string, session: ClientSession) {
        const { matchedCount } = await sendRecordModel.updateOne(
            {
                _id: recordId,
                status: from,
            } as QueryFilter<R>,
            {
                $set: {
                    failureReason,
                    status: to,
                },
                $unset: { attemptId: 1 },
            },
            { session },
        );

        return matchedCount > 0;
    }

    return {
        async enqueue(data) {
            await queue.add(context.queueName, data, { jobId: data.recordId });
        },
        async markPublishFailed(recordId, failureReason, session) {
            return await settleRecord(recordId, SendRecordStatus.Pending, SendRecordStatus.Failed, failureReason, session)
              || await settleRecord(recordId, SendRecordStatus.Processing, SendRecordStatus.DeliveryUnknown, failureReason, session);
        },
        name: options.name,
        async start(signal) {
            reconciler.start(signal);
            workerGroup.add(createSendJobWorker(context));
            await raceAbort(queue.waitUntilReady(), signal);
            await workerGroup.start(signal);
        },
        async stop() {
            await runCleanups(
                options.name,
                [
                    async () => await reconciler.stop(),
                    async () => {
                        if (!await workerGroup.close()) throw new Error('Worker cleanup failed');
                    },
                    async () => await options.providers.closeAll(),
                    async () => await queue.close(),
                ],
            );
        },
    };
}
