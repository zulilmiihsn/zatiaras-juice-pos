import { registerCashLaunch } from './compiled-offline-launch/cash-launch';
import { registerCoordinatedReplay } from './compiled-offline-launch/coordinated-replay';
import { registerCallerAndReceipts } from './compiled-offline-launch/caller-and-receipts';

registerCashLaunch();
registerCoordinatedReplay();
registerCallerAndReceipts();
