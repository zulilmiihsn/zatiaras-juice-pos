const CHIME_FREQUENCIES = [659.25, 783.99, 987.77] as const;

export function createOrderNotificationAudio(onReadyChange: (ready: boolean) => void) {
	let audio: AudioContext | null = null;
	const activeNotes = new Set<OscillatorNode>();
	const incomingNotes = new Set<OscillatorNode>();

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

	function stopIncoming(): void {
		for (const note of incomingNotes) note.stop();
		incomingNotes.clear();
	}

	function stop(includeIncoming = true): void {
		if (includeIncoming) stopIncoming();
		for (const note of activeNotes) note.stop();
		activeNotes.clear();
	}

	function chime(incoming = false): void {
		if (!audio || audio.state !== 'running') {
			onReadyChange(false);
			return;
		}
		if (incoming) stop();
		else if (incomingNotes.size) return;
		const notes = incoming ? incomingNotes : activeNotes;
		const now = audio.currentTime;
		const wave = incoming
			? audio.createPeriodicWave([0, 0, 0, 0, 0], [0, 0.73, 0.28, 0.18, 0.07])
			: null;
		for (let index = 0; index < (incoming ? 9 : 3); index++) {
			const oscillator = audio.createOscillator();
			notes.add(oscillator);
			if (wave) oscillator.setPeriodicWave(wave);
			const gain = audio.createGain();
			const step = index % CHIME_FREQUENCIES.length;
			const start = now + Math.floor(index / 3) * 1.04 + step * 0.2;
			const duration = incoming && step === 2 ? 0.42 : 0.18;
			oscillator.frequency.value = CHIME_FREQUENCIES[step];
			gain.gain.setValueAtTime(0, start);
			gain.gain.linearRampToValueAtTime(incoming ? 0.9 : 0.5, start + (incoming ? 0.008 : 0.02));
			if (incoming) gain.gain.linearRampToValueAtTime(0.68, start + duration * 0.67);
			gain.gain.exponentialRampToValueAtTime(0.001, start + duration - 0.01);
			oscillator.connect(gain);
			gain.connect(audio.destination);
			oscillator.start(start);
			oscillator.stop(start + duration);
			oscillator.onended = () => {
				notes.delete(oscillator);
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
		stopIncoming,
		chime,
		close
	};
}
