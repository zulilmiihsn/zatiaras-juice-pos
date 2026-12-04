export type ApprovedErrorCode =
	| 'BRANCH_FORBIDDEN'
	| 'CSRF_INVALID'
	| 'FORBIDDEN'
	| 'INVALID_BRANCH'
	| 'INVALID_CREDENTIALS'
	| 'INVALID_JSON'
	| 'INVALID_ROLE'
	| 'NOT_FOUND'
	| 'NO_DATA'
	| 'PAYLOAD_TOO_LARGE'
	| 'RATE_LIMITED'
	| 'RATE_LIMITER_UNAVAILABLE'
	| 'SERVER_ERROR'
	| 'SERVICE_UNAVAILABLE'
	| 'UNAUTHORIZED'
	| 'UNSUPPORTED_EVENT_TYPE'
	| 'USERNAME_EXISTS'
	| 'VALIDATION_ERROR'
	| 'WEAK_PASSWORD';

export type ErrorCode = ApprovedErrorCode | (string & {});

export interface DomainErrorOptions {
	code?: ErrorCode;
	retryAfterSeconds?: number;
	details?: Record<string, unknown>;
	cause?: unknown;
}

export function defaultErrorCodeForStatus(status: number): ApprovedErrorCode {
	if (status === 400) return 'VALIDATION_ERROR';
	if (status === 401) return 'UNAUTHORIZED';
	if (status === 403) return 'FORBIDDEN';
	if (status === 404) return 'NOT_FOUND';
	if (status === 413) return 'PAYLOAD_TOO_LARGE';
	if (status === 429) return 'RATE_LIMITED';
	if (status === 503) return 'SERVICE_UNAVAILABLE';
	if (status >= 500) return 'SERVER_ERROR';
	return 'VALIDATION_ERROR';
}

/**
 * Base error domain server yang bebas dari SvelteKit agar service, use case,
 * dan worker tidak bergantung pada `@sveltejs/kit`. Route HTTP memetakannya
 * ke `HttpError` atau `Response` terstandar di boundary.
 */
export class DomainError extends Error {
	readonly status: number;
	readonly code: ErrorCode;
	readonly retryAfterSeconds?: number;
	readonly details?: Record<string, unknown>;

	constructor(status: number, message: string, optionsOrCode?: ErrorCode | DomainErrorOptions) {
		const options: DomainErrorOptions =
			typeof optionsOrCode === 'string' ? { code: optionsOrCode } : (optionsOrCode ?? {});
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = 'DomainError';
		this.status = status;
		this.code = options.code ?? defaultErrorCodeForStatus(status);
		this.retryAfterSeconds = options.retryAfterSeconds;
		this.details = options.details;
	}
}

export function isDomainError(value: unknown): value is DomainError {
	return value instanceof DomainError;
}

export function domainErrorResponse(err: DomainError): Response {
	const body: Record<string, unknown> = {
		success: false,
		code: err.code,
		message: err.message
	};
	if (err.retryAfterSeconds !== undefined) {
		body.retryAfterSeconds = err.retryAfterSeconds;
	}
	if (err.details !== undefined) {
		body.details = err.details;
	}
	return new Response(JSON.stringify(body), {
		status: err.status,
		headers: {
			'Content-Type': 'application/json',
			...(err.retryAfterSeconds !== undefined
				? { 'Retry-After': String(err.retryAfterSeconds) }
				: {})
		}
	});
}
