const CHIME_FREQUENCIES = [659.25, 783.99, 987.77] as const;

export function createOrderNotificationAudio(onReadyChange: (ready: boolean) => void) {
	let audio: AudioContext | null = null;
	const activeNotes = new Set<OscillatorNode>();

	async function unlock(isStillActive: () => boolean): Promise<void> {
		try {
			if (!audio) {
				const created = new AudioContext();
				created.onstatechange = () => {
					if (audio === created) onReadyChange(isStillActive() && created.state === 'running');
				};
				audio = created;
			}
			const currentAudio = audio;
			await currentAudio.resume();
			if (audio === currentAudio && isStillActive()) {
				onReadyChange(currentAudio.state === 'running');
			}
		} catch {
			onReadyChange(false);
		}
	}

	function stop(): void {
		for (const note of activeNotes) note.stop();
		activeNotes.clear();
	}

	function chime(): void {
		if (!audio || audio.state !== 'running') {
			onReadyChange(false);
			return;
		}
		const now = audio.currentTime;
		for (let index = 0; index < CHIME_FREQUENCIES.length; index++) {
			const oscillator = audio.createOscillator();
			activeNotes.add(oscillator);
			const gain = audio.createGain();
			const start = now + index * 0.2;
			oscillator.frequency.value = CHIME_FREQUENCIES[index];
			gain.gain.setValueAtTime(0, start);
			gain.gain.linearRampToValueAtTime(0.5, start + 0.02);
			gain.gain.exponentialRampToValueAtTime(0.001, start + 0.17);
			oscillator.connect(gain);
			gain.connect(audio.destination);
			oscillator.start(start);
			oscillator.stop(start + 0.18);
			oscillator.onended = () => {
				activeNotes.delete(oscillator);
				oscillator.disconnect();
				gain.disconnect();
			};
		}
	}

	function close(): void {
		stop();
		if (audio) audio.onstatechange = null;
		void audio?.close().catch(() => {
			/* Browser teardown can close audio first. */
		});
		audio = null;
		onReadyChange(false);
	}

	return {
		unlock,
		stop,
		chime,
		close
	};
}
