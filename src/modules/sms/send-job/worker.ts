import { JobType } from '@kcs-project/pack/constants/job';
import { SmsSendRecordStatus } from '@kcs-project/pack/constants/sms';
import { SmsProviderModel } from '@kcs-project/pack/models/sms/provider';
import type { SmsSendRecord } from '@kcs-project/pack/models/sms/send-record';
import { SmsSendRecordModel } from '@kcs-project/pack/models/sms/send-record';
import { getOrCreateSmsProviderInstance } from '@kcs-project/pack/providers/sms';
import type { LeanedSmsProvider } from '@kcs-project/pack/providers/sms';
import { SmsProviderError } from '@kcs-project/pack/providers/sms/error';
import { jobOutboxEventPayloadVariants } from '@kcs-project/pack/schemas/job';
import { EnhancedDate } from '@kikiutils/shared/classes/enhanced-date';
import { getErrorMessage } from '@kikiutils/shared/general';
import type { Logger } from '@kikiutils/shared/logger/types';
import {
    UnrecoverableError,
    Worker,
} from 'bullmq';
import type { Job } from 'bullmq';
import type { UpdateQuery } from 'mongoose';
import { Types } from 'mongoose';
import { nanoid } from 'nanoid';

import { createBullMqOptions } from '@/libs/bullmq';

import { smsSendJobQueueName } from './queue';
import type { SmsSendJobData } from './types';

type SmsSendJob = Job<SmsSendJobData, void>;

export function createSmsSendJobBullMqWorker(logger: Logger) {
    // Functions
    const hasRetryRemaining = (job: SmsSendJob) => job.attemptsMade + 1 < (job.opts.attempts ?? 1);
    // A provider marked as used can no longer be deleted, so each one needs marking only once per process.
    const usedProviderIds = new Set<string>();

    async function markProviderUsed(providerId: Types.ObjectId) {
        const id = providerId.toHexString();
        if (usedProviderIds.has(id)) return true;
        const { matchedCount } = await SmsProviderModel.updateOne(
            {
                _id: providerId,
                usedAt: { $exists: false },
            },
            { $set: { usedAt: new EnhancedDate() } },
            // Keeps updatedAt intact so the marker does not fail an admin's concurrent not-modified update.
            { timestamps: false },
        );

        // No match means the provider was either already marked or deleted before this send.
        if (!matchedCount && !await SmsProviderModel.exists({ _id: providerId })) return false;
        usedProviderIds.add(id);
        return true;
    }

    async function processSendJob(job: SmsSendJob, signal?: AbortSignal) {
        const payloadParseResult = await jobOutboxEventPayloadVariants.safeParse(JobType.SendSms, job.data);
        if (!payloadParseResult.success) {
            throw new UnrecoverableError(`Invalid sms send job payload: ${payloadParseResult.error.message}`);
        }

        const attemptId = nanoid();
        const smsSendRecord = await SmsSendRecordModel.findOneAndUpdate(
            {
                _id: new Types.ObjectId(payloadParseResult.data.recordId),
                status: SmsSendRecordStatus.Pending,
            },
            {
                $set: {
                    attemptId,
                    status: SmsSendRecordStatus.Processing,
                },
            },
            { returnDocument: 'after' },
        );

        if (!smsSendRecord) return;
        let smsProviders: LeanedSmsProvider[];
        try {
            smsProviders = await SmsProviderModel
                .find({ enabled: true })
                .sort({ priority: -1 })
                .select([
                    'apiProxyUrl',
                    'cacheKey',
                    'code',
                    'config',
                ])
                .lean();
        } catch (error) {
            const status = hasRetryRemaining(job) ? SmsSendRecordStatus.Pending : SmsSendRecordStatus.Failed;
            await SmsSendRecordModel.assertUpdateOneSuccess(
                {
                    _id: smsSendRecord._id,
                    attemptId,
                    status: SmsSendRecordStatus.Processing,
                },
                {
                    $set: {
                        failureReason: getErrorMessage(error),
                        status,
                    },
                    $unset: { attemptId: true },
                },
            );

            if (status === SmsSendRecordStatus.Pending) throw error;
            return;
        }

        const $set: Partial<SmsSendRecord> = { status: SmsSendRecordStatus.Failed };
        const $unset: NonNullable<UpdateQuery<SmsSendRecord>['$unset']> = { attemptId: true };
        let retryableError: Error | undefined;
        if (!smsProviders.length) $set.failureReason = '沒有可用的服務商';
        else {
            for (const smsProvider of smsProviders) {
                try {
                    if (!await markProviderUsed(smsProvider._id)) continue;
                } catch (error) {
                    $set.failureReason = getErrorMessage(error);
                    retryableError ??= error as Error;
                    continue;
                }

                $set.provider = smsProvider._id;
                try {
                    const smsProviderInstance = getOrCreateSmsProviderInstance(smsProvider);
                    const sendResult = await smsProviderInstance.sendSms(smsSendRecord, signal);
                    $set.providerTransactionId = sendResult.transactionId;
                    $set.status = SmsSendRecordStatus.Succeeded;
                    // An earlier provider's failure may be set; MongoDB rejects setting and unsetting the same field.
                    delete $set.failureReason;
                    $unset.failureReason = true;
                    break;
                } catch (error) {
                    $set.failureReason = getErrorMessage(error);
                    if (!(error instanceof SmsProviderError) || error.outcome === 'unknown') {
                        $set.status = SmsSendRecordStatus.DeliveryUnknown;
                        break;
                    }

                    if (error.retryable) retryableError ??= error;
                }
            }

            if ($set.status === SmsSendRecordStatus.Failed) $set.failureReason ??= '沒有可用的服務商';
            if ($set.status === SmsSendRecordStatus.Failed && retryableError && hasRetryRemaining(job)) {
                $set.status = SmsSendRecordStatus.Pending;
            }
        }

        await SmsSendRecordModel.assertUpdateOneSuccess(
            {
                _id: smsSendRecord._id,
                attemptId,
                status: SmsSendRecordStatus.Processing,
            },
            {
                $set,
                $unset,
            },
        );

        if ($set.status === SmsSendRecordStatus.Failed) {
            logger.error(
                'Sms send job failed',
                {
                    error: $set.failureReason,
                    recordId: smsSendRecord._id,
                },
            );
        } else if ($set.status === SmsSendRecordStatus.DeliveryUnknown) {
            logger.warn(
                'Sms send delivery is unknown',
                {
                    error: $set.failureReason,
                    recordId: smsSendRecord._id,
                },
            );
        }

        if ($set.status === SmsSendRecordStatus.Pending && retryableError) throw retryableError;
    }

    return new Worker<SmsSendJobData, void>(
        smsSendJobQueueName,
        async (job, _token, signal) => await processSendJob(job, signal),
        {
            autorun: false,
            concurrency: Math.abs(Number(process.env.SMS_SEND_JOB_WORKER_CONCURRENCY)) || 4,
            maxStalledCount: 1,
            ...createBullMqOptions(smsSendJobQueueName),
        },
    );
}
