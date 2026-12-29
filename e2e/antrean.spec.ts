import { registerQueueViews } from './antrean/queue-views';
import { registerQueueActions } from './antrean/queue-actions';
import { registerStatusReplay } from './antrean/status-replay';

registerQueueViews();
registerQueueActions();
registerStatusReplay();
