import type { JobType } from '@kcs-project/pack/constants/job';
import type { SendRecordStatus } from '@kcs-project/pack/constants/send-record';
import type {
    BaseMongooseHydratedDocument,
    BaseMongoosePaginateModel,
} from '@kikiutils/mongoose/types';
import type { Logger } from '@kikiutils/shared/logger/types';
import type { Types } from 'mongoose';

interface LeanedSendProvider {
    _id: Types.ObjectId;
}

export interface SendChannelContext<P extends SendProviderDocType, L extends LeanedSendProvider, R extends SendRecordDocType> {
    logger: Logger;
    options: SendChannelOptions<P, L, R>;
    queueName: string;
}

export interface SendChannelOptions<P extends SendProviderDocType, L extends LeanedSendProvider, R extends SendRecordDocType> {
    concurrency: number;
    jobType: JobType;
    /**
     * Lowercase channel name used in the queue name, Redis keys and logs.
     */
    name: string;
    providerModel: BaseMongoosePaginateModel<P>;
    providers: SendProviderRegistry<L, R>;
    sendRecordModel: BaseMongoosePaginateModel<R>;
}

export interface SendProviderDocType {
    _id: Types.ObjectId;
    enabled: boolean;
    priority: number;
}

interface SendProviderRegistry<L extends LeanedSendProvider, R extends SendRecordDocType> {
    closeAll: () => Promise<void>;
    get: (provider: L) => { send: (sendRecord: BaseMongooseHydratedDocument<R>, signal?: AbortSignal) => Promise<{ transactionId?: string }> };
}

export interface SendRecordDocType {
    _id: Types.ObjectId;
    attemptId?: string;
    failureReason?: string;
    provider?: Types.ObjectId;
    providerTransactionId?: string;
    status: SendRecordStatus;
}
