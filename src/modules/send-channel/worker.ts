import { SendRecordStatus } from '@kcs-project/pack/constants/send-record';
import { ProviderError } from '@kcs-project/pack/libs/provider/errors/provider-error';
import { jobOutboxEventPayloadVariants } from '@kcs-project/pack/schemas/job';
import type { BaseMongooseHydratedDocument } from '@kikiutils/mongoose/types';
import { getErrorMessage } from '@kikiutils/shared/general';
import {
    UnrecoverableError,
    Worker,
} from 'bullmq';
import type { Job } from 'bullmq';
import type { QueryFilter } from 'mongoose';
import { Types } from 'mongoose';
import { nanoid } from 'nanoid';

import { createBullMqOptions } from '@/libs/bullmq';

import type {
    SendChannelContext,
    SendProviderDocType,
    SendRecordDocType,
} from './types';

type SendJob = Job<SendJobData, void>;

export interface SendJobData {
    recordId: string;
}

export function createSendJobWorker<P extends SendProviderDocType, L extends { _id: Types.ObjectId }, R extends SendRecordDocType>({
    logger,
    options,
    queueName,
}: SendChannelContext<P, L, R>) {
    const {
        providerModel,
        sendRecordModel,
    } = options;

    // Functions
    const hasRetryRemaining = (job: SendJob) => job.attemptsMade + 1 < (job.opts.attempts ?? 1);

    function processingRecordFilter(sendRecord: BaseMongooseHydratedDocument<R>, attemptId: string) {
        return {
            _id: sendRecord._id,
            attemptId,
            status: SendRecordStatus.Processing,
        } as QueryFilter<R>;
    }

    async function processSendJob(job: SendJob, signal?: AbortSignal) {
        const payloadParseResult = await jobOutboxEventPayloadVariants.safeParse(options.jobType, job.data);
        if (!payloadParseResult.success) {
            throw new UnrecoverableError(`Invalid ${options.name} send job payload: ${payloadParseResult.error.message}`);
        }

        const attemptId = nanoid();
        const sendRecord = await sendRecordModel.findOneAndUpdate(
            {
                _id: new Types.ObjectId(payloadParseResult.data.recordId),
                status: SendRecordStatus.Pending,
            } as QueryFilter<R>,
            {
                $set: {
                    attemptId,
                    status: SendRecordStatus.Processing,
                },
            },
            { returnDocument: 'after' },
        );

        if (!sendRecord) return;
        let providers: L[];
        try {
            providers = await providerModel
                .find({ enabled: true } as QueryFilter<P>)
                .sort({ priority: -1 })
                .select([
                    'apiProxyUrl',
                    'cacheKey',
                    'code',
                    'config',
                ])
                .lean<L[]>();
        } catch (error) {
            const status = hasRetryRemaining(job) ? SendRecordStatus.Pending : SendRecordStatus.Failed;
            await sendRecordModel.assertUpdateOneSuccess(
                processingRecordFilter(sendRecord, attemptId),
                {
                    $set: {
                        failureReason: getErrorMessage(error),
                        status,
                    },
                    $unset: { attemptId: true },
                },
            );

            if (status === SendRecordStatus.Pending) throw error;
            return;
        }

        const $set: Partial<SendRecordDocType> = { status: SendRecordStatus.Failed };
        const $unset: Record<string, true> = { attemptId: true };
        let retryableError: Error | undefined;
        if (!providers.length) $set.failureReason = '沒有可用的服務商';
        else {
            for (const provider of providers) {
                $set.provider = provider._id;
                try {
                    const sendResult = await options.providers.get(provider).send(sendRecord, signal);
                    $set.providerTransactionId = sendResult.transactionId;
                    $set.status = SendRecordStatus.Succeeded;
                    // An earlier provider's failure may be set; MongoDB rejects setting and unsetting the same field.
                    delete $set.failureReason;
                    $unset.failureReason = true;
                    break;
                } catch (error) {
                    $set.failureReason = getErrorMessage(error);
                    if (!(error instanceof ProviderError) || error.outcome === 'unknown') {
                        $set.status = SendRecordStatus.DeliveryUnknown;
                        break;
                    }

                    if (error.retryable) retryableError ??= error;
                }
            }

            if ($set.status === SendRecordStatus.Failed) $set.failureReason ??= '沒有可用的服務商';
            if ($set.status === SendRecordStatus.Failed && retryableError && hasRetryRemaining(job)) {
                $set.status = SendRecordStatus.Pending;
            }
        }

        await sendRecordModel.assertUpdateOneSuccess(
            processingRecordFilter(sendRecord, attemptId),
            {
                $set,
                $unset,
            },
        );

        if ($set.status === SendRecordStatus.Failed) {
            logger.error(
                'Send job failed',
                {
                    error: $set.failureReason,
                    recordId: sendRecord._id,
                },
            );
        } else if ($set.status === SendRecordStatus.DeliveryUnknown) {
            logger.warn(
                'Send delivery is unknown',
                {
                    error: $set.failureReason,
                    recordId: sendRecord._id,
                },
            );
        }

        if ($set.status === SendRecordStatus.Pending && retryableError) throw retryableError;
    }

    return new Worker<SendJobData, void>(
        queueName,
        async (job, _token, signal) => await processSendJob(job, signal),
        {
            autorun: false,
            concurrency: options.concurrency,
            maxStalledCount: 1,
            ...createBullMqOptions(queueName),
        },
    );
}
