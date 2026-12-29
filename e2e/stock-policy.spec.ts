import { test } from '@playwright/test';
import { registerMonitoringToggle } from './stock-policy/monitoring-toggle';
import { registerDraftConflicts } from './stock-policy/draft-conflicts';

test.describe('Stock Monitoring Toggle', () => {
	registerMonitoringToggle();
	registerDraftConflicts();
});
