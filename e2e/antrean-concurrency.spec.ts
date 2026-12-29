import { registerStatusIntents } from './antrean-concurrency/status-intents';
import { registerStorageAndOrdering } from './antrean-concurrency/storage-and-ordering';
import { registerFailureRecovery } from './antrean-concurrency/failure-recovery';

registerStatusIntents();
registerStorageAndOrdering();
registerFailureRecovery();
