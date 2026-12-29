import { registerCheckoutQueue } from './pos/checkout-queue';
import { registerCheckoutRecovery } from './pos/checkout-recovery';
import { registerCashAndLayout } from './pos/cash-and-layout';

registerCheckoutQueue();
registerCheckoutRecovery();
registerCashAndLayout();
