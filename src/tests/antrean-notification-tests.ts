import { checkNotificationDevices } from './helpers/antreanNotificationDeviceChecks';
import { checkNotificationCheckout } from './helpers/antreanNotificationCheckoutChecks';
import { checkNotificationDelivery } from './helpers/antreanNotificationDeliveryChecks';
import { first, second, now, realNow } from './helpers/antreanNotificationFixture';

Date.now = () => now;
try {
	await checkNotificationDevices();
	await checkNotificationCheckout();
	await checkNotificationDelivery();
	console.log(
		`Antrean notification backend: crypto, role/tenant/ownership, actual checkout atomicity, replay, recipient suppression, durable retries/leases/ack-crash passed (${process.argv.includes('--d1') ? 'workerd D1' : 'SQLite'}).`
	);
} finally {
	Date.now = realNow;
	try {
		await second.close();
	} finally {
		await first.close();
	}
}
