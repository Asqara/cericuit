import { useEffect, useRef, useState } from 'react';

const melody = [523, 659, 784, 659, 587, 659, 493, 392, 440, 523, 659, 784, 880, 784, 659, 587];
const bass = [261, 196, 220, 174];

class RoomAudio {
  private context?: AudioContext;
  private musicBus?: GainNode;
  private effectBus?: GainNode;
  private noise?: AudioBuffer;
  private beat = 0;
  private timer?: number;
  private unlocked = false;
  private music = false;
  private effects = true;
  private playing = true;

  private ensureContext() {
    if (!this.context && typeof AudioContext !== 'undefined') {
      this.context = new AudioContext();
      this.musicBus = this.context.createGain();
      this.effectBus = this.context.createGain();
      this.musicBus.connect(this.context.destination);
      this.effectBus.connect(this.context.destination);
    }
  }

  unlock() {
    if (!this.unlocked) {
      this.unlocked = true;
      this.ensureContext();
    }
    if (this.context?.state === 'suspended') void this.context.resume().catch(() => undefined);
    this.refresh();
  }

  configure(music: boolean, effects: boolean, playing: boolean) {
    this.music = music;
    this.effects = effects;
    this.playing = playing;
    this.refresh();
  }

  refresh = () => {
    if (!this.context || !this.musicBus || !this.effectBus) return;
    const audible = this.unlocked && this.playing && !document.hidden;
    this.musicBus.gain.setTargetAtTime(audible && this.music ? 1 : 0, this.context.currentTime, 0.016);
    this.effectBus.gain.setTargetAtTime(audible && this.effects ? 1 : 0, this.context.currentTime, 0.016);
    if (audible && this.music) {
      if (this.timer === undefined) {
        this.playBeat();
        this.timer = window.setInterval(this.playBeat, 390);
      }
    } else {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
  };

  private playBeat = () => {
    const index = this.beat++ % melody.length;
    this.tone(melody[index], 0.57, 0.024, 0, this.musicBus);
    if (index % 4 === 0) this.tone(bass[index / 4], 1.2, 0.025, 0, this.musicBus);
  };

  private tone(frequency: number, duration: number, volume: number, delay = 0, bus = this.effectBus) {
    const context = this.context;
    if (!context || !bus) return;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    const start = context.currentTime + delay;
    oscillator.frequency.value = frequency;
    oscillator.connect(gain).connect(bus);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.01);
  }

  cue(frequency: number) {
    if (this.effects && this.playing && !document.hidden) this.tone(frequency, 0.13, 0.04);
  }

  draw(leadMs: number, durationMs: number, reduced: boolean) {
    const context = this.context;
    const bus = this.effectBus;
    if (!context || !bus || !this.effects || !this.playing || document.hidden || leadMs + durationMs < 50) return;
    const duration = durationMs / 1000;
    const lead = leadMs / 1000;
    const start = context.currentTime + lead;
    if (lead >= -0.03) this.tone(392, 0.19, 0.05, Math.max(0, lead));

    if (!reduced) {
      if (!this.noise) {
        this.noise = context.createBuffer(1, context.sampleRate, context.sampleRate);
        const samples = this.noise.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
      }
      for (const [index, offset] of [0.085, 0.31, 0.54].entries()) {
        const time = start + duration * offset;
        if (time < context.currentTime) continue;
        const length = duration * 0.34;
        const source = context.createBufferSource();
        const filter = context.createBiquadFilter();
        const pan = context.createStereoPanner();
        const gain = context.createGain();
        source.buffer = this.noise;
        filter.type = 'bandpass';
        filter.Q.value = 1.8;
        filter.frequency.setValueAtTime(290, time);
        filter.frequency.exponentialRampToValueAtTime(2100 + index * 400, time + length * 0.47);
        filter.frequency.exponentialRampToValueAtTime(390, time + length);
        const direction = index % 2 ? 1 : -1;
        pan.pan.setValueAtTime(direction * 0.8, time);
        pan.pan.linearRampToValueAtTime(-direction * 0.8, time + length);
        gain.gain.setValueAtTime(0, time);
        gain.gain.linearRampToValueAtTime(0.27, time + length * 0.44);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + length);
        source.connect(filter).connect(pan).connect(gain).connect(bus);
        source.start(time);
        source.stop(time + length);
      }

      for (const [index, offset] of [0.09, 0.145, 0.2, 0.25, 0.30, 0.35, 0.4, 0.45, 0.51, 0.58, 0.66, 0.75, 0.85].entries()) {
        const time = start + duration * offset;
        if (time < context.currentTime) continue;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'triangle';
        oscillator.frequency.setValueAtTime(550 + index * 64, time);
        oscillator.frequency.exponentialRampToValueAtTime(260 + index * 25, time + 0.04);
        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.linearRampToValueAtTime(0.072, time + 0.003);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.06);
        oscillator.connect(gain).connect(bus);
        oscillator.start(time);
        oscillator.stop(time + 0.065);
      }
    }

    const landing = Math.max(0, lead + duration);
    this.tone(659, 0.15, 0.06, landing);
    this.tone(988, 0.3, 0.045, landing + 0.09);
  }

  close() {
    window.clearInterval(this.timer);
    this.timer = undefined;
    if (this.context && this.context.state !== 'closed') void this.context.close().catch(() => undefined);
    this.context = undefined;
    this.musicBus = undefined;
    this.effectBus = undefined;
    this.noise = undefined;
    this.unlocked = false;
  }
}

function readPreference(key: string, fallback: boolean) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === 'true';
  } catch {
    return fallback;
  }
}

function storePreference(key: string, value: boolean) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // The settings still apply in this tab when storage is unavailable.
  }
}

export function useRoomAudio(playing: boolean) {
  const [music, setMusic] = useState(() => readPreference('cericuit.music', true));
  const [effects, setEffects] = useState(() => readPreference('cericuit.effects', true));
  const service = useRef<RoomAudio | null>(null);
  service.current ??= new RoomAudio();
  const audio = service.current;

  useEffect(() => {
    const unlock = () => audio.unlock();
    const unlockPointer = (event: PointerEvent) => {
      if ((event.type === 'pointerdown') === (event.pointerType === 'mouse')) audio.unlock();
    };
    document.addEventListener('pointerdown', unlockPointer);
    document.addEventListener('pointerup', unlockPointer);
    document.addEventListener('keydown', unlock);
    document.addEventListener('visibilitychange', audio.refresh);
    return () => {
      document.removeEventListener('pointerdown', unlockPointer);
      document.removeEventListener('pointerup', unlockPointer);
      document.removeEventListener('keydown', unlock);
      document.removeEventListener('visibilitychange', audio.refresh);
      audio.close();
    };
  }, [audio]);

  useEffect(() => {
    audio.configure(music, effects, playing);
  }, [audio, music, effects, playing]);

  const toggleMusic = () => {
    audio.unlock();
    setMusic(!music);
    storePreference('cericuit.music', !music);
  };
  const toggleEffects = () => {
    audio.unlock();
    audio.configure(music, !effects, playing);
    if (!effects) audio.cue(780);
    setEffects(!effects);
    storePreference('cericuit.effects', !effects);
  };

  return { music, effects, toggleMusic, toggleEffects, audio };
}
