import { EmailSendRecordStatus } from '@kcs-project/pack/constants/email';
import { JobType } from '@kcs-project/pack/constants/job';
import { EmailProviderModel } from '@kcs-project/pack/models/email/provider';
import type { EmailSendRecord } from '@kcs-project/pack/models/email/send-record';
import { EmailSendRecordModel } from '@kcs-project/pack/models/email/send-record';
import type { LeanedEmailProvider } from '@kcs-project/pack/providers/email';
import { getOrCreateEmailProviderInstance } from '@kcs-project/pack/providers/email';
import { EmailProviderError } from '@kcs-project/pack/providers/email/error';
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

import { emailSendJobQueueName } from './queue';
import type { EmailSendJobData } from './types';

type EmailSendJob = Job<EmailSendJobData, void>;

export function createEmailSendJobBullMqWorker(logger: Logger) {
    // Functions
    const hasRetryRemaining = (job: EmailSendJob) => job.attemptsMade + 1 < (job.opts.attempts ?? 1);
    // A provider marked as used can no longer be deleted, so each one needs marking only once per process.
    const usedProviderIds = new Set<string>();

    async function markProviderUsed(providerId: Types.ObjectId) {
        const id = providerId.toHexString();
        if (usedProviderIds.has(id)) return true;
        const { matchedCount } = await EmailProviderModel.updateOne(
            {
                _id: providerId,
                usedAt: { $exists: false },
            },
            { $set: { usedAt: new EnhancedDate() } },
            // Keeps updatedAt intact so the marker does not fail an admin's concurrent not-modified update.
            { timestamps: false },
        );

        // No match means the provider was either already marked or deleted before this send.
        if (!matchedCount && !await EmailProviderModel.exists({ _id: providerId })) return false;
        usedProviderIds.add(id);
        return true;
    }

    async function processSendJob(job: EmailSendJob, signal?: AbortSignal) {
        const payloadParseResult = await jobOutboxEventPayloadVariants.safeParse(JobType.SendEmail, job.data);
        if (!payloadParseResult.success) {
            throw new UnrecoverableError(`Invalid email send job payload: ${payloadParseResult.error.message}`);
        }

        const attemptId = nanoid();
        const emailSendRecord = await EmailSendRecordModel.findOneAndUpdate(
            {
                _id: new Types.ObjectId(payloadParseResult.data.recordId),
                status: EmailSendRecordStatus.Pending,
            },
            {
                $set: {
                    attemptId,
                    status: EmailSendRecordStatus.Processing,
                },
            },
            { returnDocument: 'after' },
        );

        if (!emailSendRecord) return;
        let emailProviders: LeanedEmailProvider[];
        try {
            emailProviders = await EmailProviderModel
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
            const status = hasRetryRemaining(job) ? EmailSendRecordStatus.Pending : EmailSendRecordStatus.Failed;
            await EmailSendRecordModel.assertUpdateOneSuccess(
                {
                    _id: emailSendRecord._id,
                    attemptId,
                    status: EmailSendRecordStatus.Processing,
                },
                {
                    $set: {
                        failureReason: getErrorMessage(error),
                        status,
                    },
                    $unset: { attemptId: true },
                },
            );

            if (status === EmailSendRecordStatus.Pending) throw error;
            return;
        }

        const $set: Partial<EmailSendRecord> = { status: EmailSendRecordStatus.Failed };
        const $unset: NonNullable<UpdateQuery<EmailSendRecord>['$unset']> = { attemptId: true };
        let retryableError: Error | undefined;
        if (!emailProviders.length) $set.failureReason = '沒有可用的服務商';
        else {
            for (const emailProvider of emailProviders) {
                try {
                    if (!await markProviderUsed(emailProvider._id)) continue;
                } catch (error) {
                    $set.failureReason = getErrorMessage(error);
                    retryableError ??= error as Error;
                    continue;
                }

                $set.provider = emailProvider._id;
                try {
                    const emailProviderInstance = getOrCreateEmailProviderInstance(emailProvider);
                    const sendResult = await emailProviderInstance.sendEmail(emailSendRecord, signal);
                    $set.providerTransactionId = sendResult.transactionId;
                    $set.status = EmailSendRecordStatus.Succeeded;
                    // An earlier provider's failure may be set; MongoDB rejects setting and unsetting the same field.
                    delete $set.failureReason;
                    $unset.failureReason = true;
                    break;
                } catch (error) {
                    $set.failureReason = getErrorMessage(error);
                    if (!(error instanceof EmailProviderError) || error.outcome === 'unknown') {
                        $set.status = EmailSendRecordStatus.DeliveryUnknown;
                        break;
                    }

                    if (error.retryable) retryableError ??= error;
                }
            }

            if ($set.status === EmailSendRecordStatus.Failed) $set.failureReason ??= '沒有可用的服務商';
            if ($set.status === EmailSendRecordStatus.Failed && retryableError && hasRetryRemaining(job)) {
                $set.status = EmailSendRecordStatus.Pending;
            }
        }

        await EmailSendRecordModel.assertUpdateOneSuccess(
            {
                _id: emailSendRecord._id,
                attemptId,
                status: EmailSendRecordStatus.Processing,
            },
            {
                $set,
                $unset,
            },
        );

        if ($set.status === EmailSendRecordStatus.Failed) {
            logger.error(
                'Email send job failed',
                {
                    error: $set.failureReason,
                    recordId: emailSendRecord._id,
                },
            );
        } else if ($set.status === EmailSendRecordStatus.DeliveryUnknown) {
            logger.warn(
                'Email send delivery is unknown',
                {
                    error: $set.failureReason,
                    recordId: emailSendRecord._id,
                },
            );
        }

        if ($set.status === EmailSendRecordStatus.Pending && retryableError) throw retryableError;
    }

    return new Worker<EmailSendJobData, void>(
        emailSendJobQueueName,
        async (job, _token, signal) => await processSendJob(job, signal),
        {
            autorun: false,
            concurrency: Math.abs(Number(process.env.EMAIL_SEND_JOB_WORKER_CONCURRENCY)) || 4,
            maxStalledCount: 1,
            ...createBullMqOptions(emailSendJobQueueName),
        },
    );
}
