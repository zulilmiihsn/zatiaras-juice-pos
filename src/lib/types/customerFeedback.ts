export interface CustomerFeedback {
	id: string;
	topic: string;
	note: string;
	orderId: string | null;
	whatsapp: string | null;
	createdAt: number;
	done: boolean;
}
