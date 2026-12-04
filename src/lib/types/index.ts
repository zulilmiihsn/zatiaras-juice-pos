/**
 * Central export barrel untuk seluruh definisi tipe domain ZatiarasPOS.
 */

export * from './ai';
export * from './cart';
export * from './laporan';
export * from './orderNotifications';
export * from './pajak';
export * from './posCatalog';
export * from './product';
export * from './store';

export type NotifModalType = 'warning' | 'success' | 'error';

export interface AppError {
	code: string;
	message: string;
	details?: string;
	stack?: string;
	timestamp: number;
	user_id?: string;
	context?: Record<string, unknown>;
}

export interface ValidationError {
	field: string;
	message: string;
	value?: unknown;
}

export interface ApiError {
	status: number;
	statusText: string;
	message: string;
	errors?: ValidationError[];
	timestamp: number;
}
