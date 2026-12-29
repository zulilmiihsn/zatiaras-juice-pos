import type { D1Database } from '@cloudflare/workers-types';
import type { BranchContext } from '../../lib/server/branchResolver';
import type { CheckoutSession } from '../../lib/server/checkout/types';
import { type FetchLike } from '../../lib/server/webOrders/types';

interface FakeWebHarness {
	orders: Map<string, Record<string, unknown>>;
	fetchImpl: FetchLike;
}

export interface KioskCheckContext {
	db: D1Database;
	env: App.Platform['env'];
	platform: App.Platform;
	samarinda: BranchContext;
	session: CheckoutSession;
	concOther: CheckoutSession;
	token: string;
	fakeWeb: (initial: Array<Record<string, unknown>>) => FakeWebHarness;
	webOrder: (id: string, overrides?: Record<string, unknown>) => Record<string, unknown>;
	acceptOptions: (target: App.Platform) => (value: Record<string, unknown>) => Promise<unknown>;
}
