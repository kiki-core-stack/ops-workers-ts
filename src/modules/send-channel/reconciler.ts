import { projectRedisKeyPrefix } from '@kcs-project/pack/constants';
import { SendRecordStatus } from '@kcs-project/pack/constants/send-record';
import { tryClaimRedisKey } from '@kcs-project/pack/libs/redis/lock';
import { JobOutboxEventModel } from '@kcs-project/pack/models/job/outbox-event';
import { EnhancedDate } from '@kikiutils/shared/classes/enhanced-date';
import type { Queue } from 'bullmq';
import { capitalize } from 'es-toolkit';
import type {
    QueryFilter,
    Types,
} from 'mongoose';

import type {
    SendChannelContext,
    SendProviderDocType,
    SendRecordDocType,
} from './types';

interface StaleSendRecord {
    _id: Types.ObjectId;
    attemptId?: string;
    status: SendRecordStatus.Pending | SendRecordStatus.Processing;
}

/**
 * Settles send records whose job was lost. Processing records are never re-enqueued, since the provider may have been
 * called; pending ones are, since no provider call is in flight and earlier attempts were certainly not accepted.
 */
export function createSendRecordReconciler<P extends SendProviderDocType, L extends { _id: Types.ObjectId }, R extends SendRecordDocType>(
    {
        logger,
        options,
        queueName,
    }: SendChannelContext<P, L, R>,
    queue: Queue,
) {
    const { sendRecordModel } = options;
    const jobLabel = `${capitalize(options.name)} send job`;
    let cronJob: Bun.CronJob | undefined;
    let reconciliationPromise: Promise<void> | undefined;
    let signal: AbortSignal | undefined;

    async function markSendRecordDeliveryUnknown(sendRecord: StaleSendRecord, reason: string) {
        if (!sendRecord.attemptId) {
            logger.warn('Cannot reconcile send record without attempt ID', { recordId: sendRecord._id });
            return;
        }

        await sendRecordModel.assertUpdateOneSuccess(
            {
                _id: sendRecord._id,
                attemptId: sendRecord.attemptId,
                status: SendRecordStatus.Processing,
            },
            {
                $set: {
                    failureReason: reason,
                    status: SendRecordStatus.DeliveryUnknown,
                },
                $unset: { attemptId: true },
            },
        );
    }

    async function reconcilePendingSendRecord(sendRecord: StaleSendRecord) {
        const recordId = sendRecord._id.toHexString();
        // Not yet published; the outbox publisher still owns it.
        if (
            await JobOutboxEventModel.exists({
                'payload.recordId': recordId,
                'type': options.jobType,
            })
        ) return;

        const job = await queue.getJob(recordId);
        if (!job) {
            await queue.add(queueName, { recordId }, { jobId: recordId });
            logger.warn('Re-enqueued pending send record whose job was lost', { recordId });
            return;
        }

        const jobState = await job.getState();
        if (jobState !== 'completed' && jobState !== 'failed') return;
        await sendRecordModel.updateOne(
            {
                _id: sendRecord._id,
                status: SendRecordStatus.Pending,
            } as QueryFilter<R>,
            {
                $set: {
                    failureReason: `${jobLabel} ended while the record was still pending`,
                    status: SendRecordStatus.Failed,
                },
            },
        );
    }

    async function reconcileProcessingSendRecord(sendRecord: StaleSendRecord) {
        const job = await queue.getJob(sendRecord._id.toString());
        if (!job) {
            // A removed job does not prove whether the provider was called, so re-enqueuing could send twice.
            await markSendRecordDeliveryUnknown(sendRecord, `${jobLabel} is no longer available`);
            return;
        }

        switch (await job.getState()) {
            case 'active':
            case 'delayed':
            case 'prioritized':
            case 'waiting':
            case 'waiting-children':
                return;
            case 'completed':
                await markSendRecordDeliveryUnknown(sendRecord, `${jobLabel} completed without a confirmed record result`);
                return;
            case 'failed':
            default:
                // A failed/stalled queue job does not prove that the provider was never reached.
                await markSendRecordDeliveryUnknown(sendRecord, `${jobLabel} ended without a confirmed delivery result`);
        }
    }

    async function reconcileBatch() {
        if (signal?.aborted) return;
        if (!await tryClaimRedisKey(`${projectRedisKeyPrefix}:${options.name}:sendJob:reconciler:lock`, 50 * 1000)) return;
        // Queried per status so a backlog of waiting pending records cannot starve stale processing ones.
        const staleBefore = new EnhancedDate().subMinutes(5);
        const sendRecords = (await Promise.all([
            SendRecordStatus.Processing,
            SendRecordStatus.Pending,
        ].map(async (status) => await sendRecordModel
            .find({
                status,
                updatedAt: { $lt: staleBefore },
            } as QueryFilter<R>)
            .select([
                '_id',
                'attemptId',
                'status',
            ])
            .sort({

                updatedAt: 1,
                _id: 1,

            })
            .limit(100)
            .lean<StaleSendRecord[]>()))).flat();

        for (const sendRecord of sendRecords) {
            if (signal?.aborted) return;
            try {
                if (sendRecord.status === SendRecordStatus.Pending) await reconcilePendingSendRecord(sendRecord);
                else await reconcileProcessingSendRecord(sendRecord);
            } catch (error) {
                if (signal?.aborted) return;
                logger.error(
                    'Send record reconciliation failed',
                    {
                        error,
                        recordId: sendRecord._id,
                    },
                );
            }
        }
    }

    function scheduleReconciliation() {
        if (reconciliationPromise || signal?.aborted) return;
        reconciliationPromise = reconcileBatch()
            .catch((error: unknown) => {
                if (!signal?.aborted) logger.error('Send record reconciliation failed', error);
            })
            .finally(() => void (reconciliationPromise = undefined));
    }

    return {
        start(lifecycleSignal: AbortSignal) {
            signal = lifecycleSignal;
            cronJob = Bun.cron('* * * * *', scheduleReconciliation);
        },
        async stop() {
            cronJob?.stop();
            cronJob = undefined;
            await reconciliationPromise;
        },
    };
}
