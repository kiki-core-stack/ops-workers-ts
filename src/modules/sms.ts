import { JobType } from '@kcs-project/pack/constants/job';
import { SmsProviderModel } from '@kcs-project/pack/models/sms/provider';
import type { SmsProvider } from '@kcs-project/pack/models/sms/provider';
import { SmsSendRecordModel } from '@kcs-project/pack/models/sms/send-record';
import type { SmsSendRecord } from '@kcs-project/pack/models/sms/send-record';
import { smsProviders } from '@kcs-project/pack/providers/sms';
import type { LeanedSmsProvider } from '@kcs-project/pack/providers/sms';

import { getPositiveIntegerEnv } from '@/libs/env';

import { createSendChannelModule } from './send-channel';

export const smsModule = createSendChannelModule<SmsProvider, LeanedSmsProvider, SmsSendRecord>({
    concurrency: getPositiveIntegerEnv('SMS_SEND_JOB_WORKER_CONCURRENCY', 4),
    jobType: JobType.SendSms,
    name: 'sms',
    providerModel: SmsProviderModel,
    providers: smsProviders,
    sendRecordModel: SmsSendRecordModel,
});
