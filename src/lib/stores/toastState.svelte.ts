import { NOTIF } from '$lib/constants/ui';

export type ToastType = 'success' | 'error' | 'warning' | 'info';
export type ToastPosition = 'top' | 'bottom';

class ToastState {
	show = $state(false);
	message = $state('');
	type = $state<ToastType>('success');
	duration = $state<number>(NOTIF.TOAST_MS);
	position = $state<ToastPosition>('top');
	private timeout: ReturnType<typeof setTimeout> | null = null;

	private clearTimer() {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
	}

	showToast(
		message: string,
		type: ToastType = 'success',
		duration: number = NOTIF.TOAST_MS,
		position: ToastPosition = 'top'
	) {
		this.message = message;
		this.type = type;
		this.duration = duration;
		this.position = position;
		this.show = true;
		this.clearTimer();
		if (duration > 0) {
			this.timeout = setTimeout(() => {
				this.show = false;
				this.timeout = null;
			}, duration);
		}
	}

	hideToast() {
		this.show = false;
		this.clearTimer();
	}
}

export const toastState = new ToastState();

export function showToast(
	message: string,
	type: ToastType = 'success',
	duration: number = NOTIF.TOAST_MS,
	position: ToastPosition = 'top'
): void {
	toastState.showToast(message, type, duration, position);
}

export function hideToast(): void {
	toastState.hideToast();
}
