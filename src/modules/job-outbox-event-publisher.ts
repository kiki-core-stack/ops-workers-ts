import { JobType } from '@kcs-project/pack/constants/job';
import { JobOutboxEventModel } from '@kcs-project/pack/models/job/outbox-event';
import type {
    JobOutboxEvent,
    JobOutboxEventDocument,
} from '@kcs-project/pack/models/job/outbox-event';
import { jobOutboxEventPayloadVariants } from '@kcs-project/pack/schemas/job';
import { getDefaultMongooseConnection } from '@kikiutils/mongoose/connection';
import { EnhancedDate } from '@kikiutils/shared/classes/enhanced-date';
import { getErrorMessage } from '@kikiutils/shared/general';
import { createLogger } from '@kikiutils/shared/logger';
import { delay } from '@kikiutils/shared/time';
import type {
    ClientSession,
    GetLeanResultType,
    mongo,
} from 'mongoose';
import { Types } from 'mongoose';
import { nanoid } from 'nanoid';

import type { ServiceModule } from '@/libs/service-module';
import { runCleanups } from '@/libs/service-module';

import { emailModule } from './email';
import type { SendChannelModule } from './send-channel';
import { smsModule } from './sms';

// Every event handled here comes from claimNextOutboxEvent, which sets publishClaimId.
type LeanedJobOutboxEvent = GetLeanResultType<JobOutboxEvent, JobOutboxEventDocument, 'findOne'> & { publishClaimId: string };

// Constants/Variables
// A missing JobType fails to compile.
const jobTypeHandlers: Readonly<Record<JobType, SendChannelModule>> = {
    [JobType.SendEmail]: emailModule,
    [JobType.SendSms]: smsModule,
};

const logger = createLogger({ prefix: '[module: job-outbox-event-publisher]' });
let changeStream: mongo.ChangeStream<JobOutboxEventDocument> | undefined;
let publishLoopPromise: Promise<void> | undefined;
let changeStreamReopenTimer: ReturnType<typeof setTimeout> | undefined;
let signal: AbortSignal;
// Aborted to wake the loop; an abort before the loop starts waiting still ends that wait immediately.
let wakeController = new AbortController();

// Functions
async function claimNextOutboxEvent() {
    const now = new EnhancedDate();
    return await JobOutboxEventModel
        .findOneAndUpdate(
            {
                $or: [
                    { publishLeaseUntil: { $exists: false } },
                    { publishLeaseUntil: { $lte: now } },
                ],
                nextPublishAt: { $lte: now },
            },
            {
                $inc: { publishAttemptCount: 1 },
                $set: {
                    publishClaimId: nanoid(),
                    publishLeaseUntil: now.addSeconds(30),
                },
            },
            { returnDocument: 'after' },
        )
        .sort({
            nextPublishAt: 1,
            _id: 1,
        })
        .lean<LeanedJobOutboxEvent>()
        .exec();
}

async function deletePublishedOutboxEvent(outboxEvent: LeanedJobOutboxEvent) {
    const deleteResult = await JobOutboxEventModel.deleteOne({
        _id: outboxEvent._id,
        publishClaimId: outboxEvent.publishClaimId,
    });

    if (!deleteResult.deletedCount) logger.warn('Job outbox event was not deleted after publishing', { eventId: outboxEvent._id });
}

async function finalizeOutboxEventFailure(outboxEvent: LeanedJobOutboxEvent, error: unknown) {
    logger.error(
        'Job outbox event publish failed',
        {
            error,
            eventId: outboxEvent._id,
            publishAttemptCount: outboxEvent.publishAttemptCount,
            type: outboxEvent.type,
        },
    );

    const finalized = await getDefaultMongooseConnection().transaction(async (session) => {
        const deleteResult = await JobOutboxEventModel.deleteOne(
            {
                _id: outboxEvent._id,
                publishClaimId: outboxEvent.publishClaimId,
            },
            { session },
        );

        if (!deleteResult.deletedCount) return false;
        await finalizeOutboxEventTarget(outboxEvent, getErrorMessage(error), session);
        return true;
    });

    if (finalized) logger.warn('Job outbox event failure finalized', { eventId: outboxEvent._id });
    else logger.warn('Job outbox event was not finalized because its claim changed', { eventId: outboxEvent._id });
}

async function finalizeOutboxEventTarget(outboxEvent: LeanedJobOutboxEvent, failureReason: string, session: ClientSession) {
    const handler = getHandler(outboxEvent);
    if (!handler) {
        logger.error('Cannot finalize the target of an unhandled job outbox event type', { eventId: outboxEvent._id });
        return;
    }

    const payloadParseResult = await jobOutboxEventPayloadVariants.safeParse(outboxEvent.type, outboxEvent.payload);
    if (!payloadParseResult.success) {
        // An invalid payload cannot identify a send record safely.
        logger.error(
            'Cannot finalize send record with invalid outbox payload',
            {
                error: payloadParseResult.error,
                eventId: outboxEvent._id,
            },
        );

        return;
    }

    const recordId = new Types.ObjectId(payloadParseResult.data.recordId);
    if (!await handler.markPublishFailed(recordId, failureReason, session)) {
        logger.warn(
            'Related send record was already finalized or not found',
            {
                eventId: outboxEvent._id,
                recordId,
            },
        );
    }
}

function getHandler(outboxEvent: LeanedJobOutboxEvent): SendChannelModule | undefined {
    // Events stored before a type was removed can still be read with that type.
    return jobTypeHandlers[outboxEvent.type];
}

/**
 * Milliseconds until the earliest event becomes claimable: rescheduled events and expired leases produce no insert
 * event, so waiting the full fallback would delay them.
 */
async function getNextClaimableDelay() {
    const now = new EnhancedDate();
    const [nextUnleasedEvent, nextLeasedEvent] = await Promise.all([
        JobOutboxEventModel
            .findOne({
                $or: [
                    { publishLeaseUntil: { $exists: false } },
                    { publishLeaseUntil: { $lte: now } },
                ],
            })
            .sort({ nextPublishAt: 1 })
            .select('nextPublishAt')
            .lean(),
        JobOutboxEventModel
            .findOne({ publishLeaseUntil: { $gt: now } })
            .sort({ publishLeaseUntil: 1 })
            .select('publishLeaseUntil')
            .lean(),
    ]);

    const dueTimes = [
        nextUnleasedEvent?.nextPublishAt.getTime(),
        nextLeasedEvent?.publishLeaseUntil?.getTime(),
    ].filter((time) => time !== undefined);

    return Math.max(0, Math.min(60 * 1000, ...dueTimes.map((time) => time - Date.now())));
}

async function handlePublishOutboxEventFailure(outboxEvent: LeanedJobOutboxEvent, error: unknown) {
    if (outboxEvent.publishAttemptCount >= 10) {
        await finalizeOutboxEventFailure(outboxEvent, error);
        return;
    }

    // 5s doubling up to 5 minutes, so the final failure comes after about 20 minutes.
    const retryDelaySeconds = Math.min(5 * 2 ** (outboxEvent.publishAttemptCount - 1), 5 * 60);
    try {
        const updateResult = await JobOutboxEventModel.updateOne(
            {
                _id: outboxEvent._id,
                publishClaimId: outboxEvent.publishClaimId,
            },
            {
                $set: { nextPublishAt: new EnhancedDate().addSeconds(retryDelaySeconds) },
                $unset: {
                    publishClaimId: 1,
                    publishLeaseUntil: 1,
                },
            },
        );

        if (!updateResult.matchedCount) {
            logger.warn('Job outbox event was not rescheduled because its claim changed', { eventId: outboxEvent._id });
        }
    } catch (retryError) {
        // If this update fails, the lease expires and the publish loop reclaims the event.
        logger.error(
            'Failed to reschedule job outbox event after publish failure',
            {
                error: retryError,
                eventId: outboxEvent._id,
                publishError: error,
            },
        );
    }
}

async function processOutboxEvent(outboxEvent: LeanedJobOutboxEvent) {
    try {
        if (!await publishOutboxEvent(outboxEvent)) return;
        await deletePublishedOutboxEvent(outboxEvent);
    } catch (error) {
        logger.error('process outbox event error:', error);
        if (!signal.aborted) await handlePublishOutboxEventFailure(outboxEvent, error);
    }
}

async function publishOutboxEvent(outboxEvent: LeanedJobOutboxEvent) {
    signal.throwIfAborted();
    const handler = getHandler(outboxEvent);
    if (!handler) {
        // Retrying cannot publish an unknown type.
        await finalizeOutboxEventFailure(outboxEvent, new Error(`Unhandled job outbox event type: ${outboxEvent.type}`));
        return false;
    }

    const payloadParseResult = await jobOutboxEventPayloadVariants.safeParse(outboxEvent.type, outboxEvent.payload);
    if (!payloadParseResult.success) {
        // Retrying cannot repair an invalid payload.
        await finalizeOutboxEventFailure(outboxEvent, payloadParseResult.error);
        return false;
    }

    await handler.enqueue(payloadParseResult.data);
    return true;
}

async function runPublishLoop() {
    while (!signal.aborted) {
        try {
            const claimedOutboxEvent = await claimNextOutboxEvent();
            if (!claimedOutboxEvent) {
                await waitForPublishLoopWakeup();
                continue;
            }

            await processOutboxEvent(claimedOutboxEvent);
        } catch (error) {
            if (signal.aborted) break;
            logger.error('Job outbox publisher loop error', error);
            await delay(1000, signal).catch(() => {
                // Aborted; the loop condition ends the loop.
            });
        }
    }
}

async function waitForPublishLoopWakeup() {
    const waitMs = await getNextClaimableDelay();
    await delay(
        waitMs,
        AbortSignal.any([
            signal,
            wakeController.signal,
        ]),
    ).catch(() => {
        // Woken by a new event or aborted by shutdown; the loop re-checks the signal.
    });

    if (wakeController.signal.aborted) wakeController = new AbortController();
}

function wakePublishLoop() {
    wakeController.abort();
}

function watchOutboxEventInserts() {
    const stream = JobOutboxEventModel.watch([{ $match: { operationType: 'insert' } }]);
    changeStream = stream;
    stream.on('change', wakePublishLoop);
    stream.on(
        'error',
        (error) => {
            logger.error('Job outbox change stream error', error);
            wakePublishLoop();
            // Some errors leave the stream errored but not closed, so it is always replaced.
            changeStreamReopenTimer ??= setTimeout(
                () => {
                    changeStreamReopenTimer = undefined;
                    if (signal.aborted || changeStream !== stream) return;
                    logger.warn('Reopening job outbox change stream');
                    void stream.close().catch((closeError: unknown) => logger.error('Failed to close job outbox change stream', closeError));
                    watchOutboxEventInserts();
                    // Inserts between the old stream failing and the new one opening produce no change event.
                    wakePublishLoop();
                },
                5000,
            );
        },
    );
}

export const jobOutboxEventPublisherModule: ServiceModule = {
    name: 'job-outbox-event-publisher',
    async start(lifecycleSignal) {
        signal = lifecycleSignal;
        watchOutboxEventInserts();
        publishLoopPromise = runPublishLoop();
    },
    async stop() {
        await runCleanups(
            'Job outbox event publisher',
            [
                async () => await publishLoopPromise,
                () => clearTimeout(changeStreamReopenTimer),
                async () => await changeStream?.close(),
            ],
        );
    },
};
