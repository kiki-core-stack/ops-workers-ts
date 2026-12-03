import { JobType } from '@kcs-project/pack/constants/job';
import { EmailProviderModel } from '@kcs-project/pack/models/email/provider';
import type { EmailProvider } from '@kcs-project/pack/models/email/provider';
import { EmailSendRecordModel } from '@kcs-project/pack/models/email/send-record';
import type { EmailSendRecord } from '@kcs-project/pack/models/email/send-record';
import { emailProviders } from '@kcs-project/pack/providers/email';
import type { LeanedEmailProvider } from '@kcs-project/pack/providers/email';

import { getPositiveIntegerEnv } from '@/libs/env';

import { createSendChannelModule } from './send-channel';

export const emailModule = createSendChannelModule<EmailProvider, LeanedEmailProvider, EmailSendRecord>({
    concurrency: getPositiveIntegerEnv('EMAIL_SEND_JOB_WORKER_CONCURRENCY', 4),
    jobType: JobType.SendEmail,
    name: 'email',
    providerModel: EmailProviderModel,
    providers: emailProviders,
    sendRecordModel: EmailSendRecordModel,
});
