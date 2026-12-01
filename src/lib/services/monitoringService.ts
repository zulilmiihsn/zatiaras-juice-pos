export type MonitoringSummary = {
	degraded?: boolean;
	sources?: {
		requestMetrics?: { available?: boolean };
		errorEvents?: { available?: boolean };
		backupRuns?: { available?: boolean };
	};
	requests?: {
		avgLatencyMs?: number;
		p95LatencyMs?: number;
		slowest?: Array<{ method: string; path: string; duration_ms: number }>;
	};
	errors?: { total?: number };
	backups?: {
		recent?: Array<{
			status: string;
			database_name: string;
			finished_at: string | null;
			started_at: string;
		}>;
	};
};

export class MonitoringHttpError extends Error {
	constructor(message = 'Monitoring tidak dapat dimuat') {
		super(message);
		this.name = 'MonitoringHttpError';
	}
}

export async function fetchMonitoringSummary(windowMinutes = 60): Promise<MonitoringSummary> {
	const response = await fetch(
		`/api/monitoring?windowMinutes=${encodeURIComponent(windowMinutes)}`,
		{
			credentials: 'include'
		}
	);
	if (!response.ok) {
		throw new MonitoringHttpError('Monitoring tidak dapat dimuat');
	}
	return (await response.json()) as MonitoringSummary;
}
