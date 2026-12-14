import { useCallback, useEffect, useMemo, useRef } from 'react';

import {
    audioMuseApi,
    AudioMuseTransition,
    hasAudioMuseEndpoint,
} from '/@/renderer/features/audiomuse/api/audiomuse-api';
import { useSettingsStore } from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { QueueSong } from '/@/shared/types/domain-types';
import { WebAudio } from '/@/shared/types/types';

// Smart fade: AudioMuse-AI plans each hand-over (cue points, tempo, EQ and fader curves)
// and the web player executes it. Each slot plays through its own small filter chain:
//   element -> highs (highshelf) -> mids (peaking) -> bass (lowshelf/highpass) -> fader -> loudness -> slot gain
// With every gain at 0 dB / 1 the chain is transparent, so it can stay in the graph.
// Guide: https://github.com/NeptuneHub/audiomuse-ai-plugin#smart-fade-transition

type Chain = {
    bass: BiquadFilterNode;
    fader: GainNode;
    high: BiquadFilterNode;
    input: AudioNode;
    loudness: GainNode;
    mid: BiquadFilterNode;
};

type Plan =
    | { fromUid: string; kind: 'failed' }
    | { fromUid: string; kind: 'pending' }
    | { fromUid: string; kind: 'ready'; transition: AudioMuseTransition };

type Running = {
    fromSlot: Slot;
    nextElement: HTMLMediaElement;
    timers: ReturnType<typeof setTimeout>[];
};

type Slot = 1 | 2;

// Start scheduling this far before the transition; progress arrives every 250 ms.
const SCHEDULE_LEAD_S = 1;
// Minimum gap between "now" events and the curves, so they never overlap.
const MIN_DELAY_S = 0.05;

const AUDIBLE_PARAMS = (chain: Chain) => [
    chain.high.gain,
    chain.mid.gain,
    chain.bass.gain,
    chain.bass.frequency,
    chain.fader.gain,
];

const createChain = (webAudio: WebAudio, slot: Slot): Chain => {
    const { context } = webAudio;
    const high = context.createBiquadFilter();
    high.type = 'highshelf';
    const mid = context.createBiquadFilter();
    mid.type = 'peaking';
    const bass = context.createBiquadFilter();
    const fader = context.createGain();
    const loudness = context.createGain();
    high.connect(mid).connect(bass).connect(fader).connect(loudness);
    loudness.connect(webAudio.gains[slot - 1]);
    const chain = { bass, fader, high, input: high, loudness, mid };
    resetChain(chain, context);
    return chain;
};

const resetChain = (chain: Chain, context: BaseAudioContext) => {
    const now = context.currentTime;
    for (const param of AUDIBLE_PARAMS(chain)) param.cancelScheduledValues(now);
    chain.high.gain.setValueAtTime(0, now);
    chain.mid.gain.setValueAtTime(0, now);
    chain.bass.type = 'lowshelf';
    chain.bass.Q.value = 1;
    chain.bass.gain.setValueAtTime(0, now);
    chain.bass.frequency.setValueAtTime(180, now);
    chain.fader.gain.setValueAtTime(1, now);
};

const usesReplayGain = () =>
    useSettingsStore.getState().playback.mpvProperties.replayGainMode !== 'no';

const setLoudness = (chain: Chain, value: number, rampSeconds = 0) => {
    const { gain } = chain.loudness;
    const now = chain.loudness.context.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    if (rampSeconds > 0) gain.linearRampToValueAtTime(value, now + rampSeconds);
    else gain.setValueAtTime(value, now);
};

const curve = (param: AudioParam, values: number[], at: number, duration: number) => {
    if (values.length < 2 || duration <= 0) return;
    // No other event may sit at `at`: Chromium rejects curves that overlap one.
    param.setValueCurveAtTime(Float32Array.from(values), at, duration);
};

export const useSmartFade = (args: {
    current?: QueueSong;
    enabled: boolean;
    getElement: (slot: Slot) => HTMLMediaElement | null;
    next?: QueueSong;
    num: Slot;
    onHandover: (fromSlot: Slot) => void;
    preservePitch: boolean;
    speed: number;
    webAudio?: WebAudio;
}) => {
    const { current, enabled, getElement, next, num, onHandover, preservePitch, speed, webAudio } =
        args;

    // Audio nodes are mutable, so they live in a ref, created once per audio context.
    const chainsRef = useRef<null | { chains: Record<Slot, Chain>; webAudio: WebAudio }>(null);
    const getChains = useCallback(() => {
        if (!webAudio) return null;
        if (chainsRef.current?.webAudio !== webAudio) {
            chainsRef.current = {
                chains: { 1: createChain(webAudio, 1), 2: createChain(webAudio, 2) },
                webAudio,
            };
        }
        return chainsRef.current.chains;
    }, [webAudio]);

    const planRef = useRef<null | Plan>(null);
    const runningRef = useRef<null | Running>(null);
    // Song that started through a smart fade: its slot already plays at its loudness level.
    const handedOverUidRef = useRef<null | string>(null);
    const cancelRef = useRef<() => void>(() => {});
    const lastCurrentUidRef = useRef<null | string>(null);

    // Latest values for timer callbacks.
    const latest = useRef({ getElement, onHandover, preservePitch, speed });
    latest.current = { getElement, onHandover, preservePitch, speed };

    // Fetch a plan for the current -> next pair as soon as both are known: the
    // transition call takes a few seconds (longer on a cold server).
    useEffect(() => {
        // A mix that is still running belongs to the old pair.
        cancelRef.current();
        planRef.current = null;
        const chains = getChains();
        if (!chains) return;

        // Per-song loudness only stays when the song came in through a smart fade.
        const otherSlot: Slot = num === 1 ? 2 : 1;
        setLoudness(chains[otherSlot], 1);
        const currentUid = current?._uniqueId ?? null;
        if (currentUid !== lastCurrentUidRef.current) {
            lastCurrentUidRef.current = currentUid;
            if (currentUid !== handedOverUidRef.current) setLoudness(chains[num], 1, 0.5);
            handedOverUidRef.current = null;
        }

        if (!enabled || !current || !next) return;

        const controller = new AbortController();
        const fromUid = current._uniqueId;
        planRef.current = { fromUid, kind: 'pending' };
        const fail = (error?: unknown) => {
            if (controller.signal.aborted) return;
            if (error) logger.warn('Smart fade plan failed', { error: String(error) });
            planRef.current = { fromUid, kind: 'failed' };
        };

        (async () => {
            if (!(await hasAudioMuseEndpoint('GET /AudioMuseAI/recording_search/transition'))) {
                return fail();
            }
            const { results } = await audioMuseApi.getSmartFade(
                [current.id, next.id],
                true,
                controller.signal,
            );
            const from = results.find((r) => r.item_id === current.id);
            const to = results.find((r) => r.item_id === next.id);
            if (from?.fade_out_seconds == null || to?.fade_in_seconds == null) return fail();

            const maxIntroSkip =
                useSettingsStore.getState().playback.audiomuse.smartFade.maxIntroSkip;
            const transition = await audioMuseApi.getTransition(
                {
                    fromId: current.id,
                    in: Math.min(to.fade_in_seconds, Math.max(0, maxIntroSkip)),
                    out: from.fade_out_seconds,
                    toId: next.id,
                },
                controller.signal,
            );
            if (controller.signal.aborted) return;
            planRef.current = { fromUid, kind: 'ready', transition };
            logger.debug('Smart fade plan ready', {
                duration: transition.duration,
                start: transition.start,
                type: transition.type,
            });

            // Loudness normalization is per song: ease the playing song to its level now,
            // well before the mix, and preset the next one (unless ReplayGain is in use).
            if (!usesReplayGain()) setLoudness(chains[num], transition.from.gain, 3);
        })().catch(fail);

        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [current?._uniqueId, enabled, getChains, next?._uniqueId, num]);

    const cancel = useCallback(() => {
        const running = runningRef.current;
        const chains = getChains();
        if (!running || !chains) return;
        runningRef.current = null;
        running.timers.forEach(clearTimeout);
        const { context } = chains[1].fader;
        resetChain(chains[1], context);
        resetChain(chains[2], context);
        setLoudness(chains[running.fromSlot === 1 ? 2 : 1], 1);
        running.nextElement.pause();
        const { getElement, preservePitch, speed } = latest.current;
        for (const slot of [1, 2] as Slot[]) {
            const element = getElement(slot);
            if (element) {
                element.playbackRate = speed || 1;
                element.preservesPitch = preservePitch;
            }
        }
        // The plan's cue no longer matches what is playing.
        if (planRef.current) planRef.current = { ...planRef.current, kind: 'failed' };
        logger.debug('Smart fade transition cancelled');
    }, [getChains]);
    cancelRef.current = cancel;

    const start = useCallback(
        (transition: AudioMuseTransition, requestedDelay: number): boolean => {
            const chains = getChains();
            if (!chains) return false;
            const fromSlot = num;
            const toSlot: Slot = num === 1 ? 2 : 1;
            const nextElement = getElement(toSlot);
            const fromElement = getElement(fromSlot);
            if (!nextElement || !fromElement) return false;

            const delay = Math.max(MIN_DELAY_S, requestedDelay);

            const nextUid = next?._uniqueId ?? null;
            const context = chains[1].fader.context;
            const at = context.currentTime + delay;
            const { duration, filters, from, to } = transition;

            setLoudness(chains[toSlot], usesReplayGain() ? 1 : to.gain);
            for (const slot of [fromSlot, toSlot]) resetChain(chains[slot], context);
            chains[toSlot].fader.gain.setValueAtTime(0, context.currentTime);

            for (const [slot, side] of [
                [fromSlot, from],
                [toSlot, to],
            ] as const) {
                const chain = chains[slot];
                chain.high.frequency.value = filters.high_hz;
                chain.mid.frequency.value = filters.mid_hz;
                chain.mid.Q.value = filters.mid_q;
                chain.bass.frequency.setValueAtTime(filters.bass_hz, context.currentTime);
                curve(chain.high.gain, side.high_db, at, duration);
                curve(chain.mid.gain, side.mid_db, at, duration);
                curve(chain.fader.gain, side.volume, at, duration);
                curve(chain.bass.gain, side.bass_db, at, duration);
            }

            if (to.highpass_hz) {
                // Song B's bass filter becomes a Butterworth high-pass (Web Audio Q is in dB here).
                const bass = chains[toSlot].bass;
                bass.type = 'highpass';
                bass.Q.value = -3.01;
                curve(bass.frequency, to.highpass_hz, at, duration);
            }

            // Cue up song B silently at its entry point.
            nextElement.pause();
            nextElement.currentTime = to.start;

            const changesSpeed = [...from.speed, ...to.speed].some((v) => Math.abs(v - 1) > 1e-4);
            const timers: ReturnType<typeof setTimeout>[] = [];

            timers.push(
                setTimeout(() => {
                    void nextElement.play().catch((error) => {
                        logger.warn('Smart fade could not start next song', {
                            error: String(error),
                        });
                        cancel();
                    });

                    if (changesSpeed) {
                        // Like a DJ deck without key lock: pitch follows speed during the mix.
                        fromElement.preservesPitch = false;
                        nextElement.preservesPitch = false;
                        const base = latest.current.speed || 1;
                        const tick = () => {
                            const i = Math.round((context.currentTime - at) / transition.step);
                            if (i < 0 || i >= from.speed.length) return;
                            fromElement.playbackRate = base * from.speed[i];
                            nextElement.playbackRate = base * to.speed[i];
                        };
                        tick();
                        const interval = setInterval(tick, transition.step * 1000);
                        timers.push(
                            setTimeout(() => clearInterval(interval), duration * 1000 + 50),
                        );
                    }
                }, delay * 1000),
            );

            timers.push(
                setTimeout(
                    () => {
                        if (runningRef.current?.nextElement !== nextElement) return;
                        runningRef.current = null;
                        const { onHandover, preservePitch, speed } = latest.current;
                        nextElement.playbackRate = speed || 1;
                        nextElement.preservesPitch = preservePitch;
                        fromElement.playbackRate = speed || 1;
                        fromElement.preservesPitch = preservePitch;
                        // Song B continues alone with every filter flat and the fader open.
                        resetChain(chains[toSlot], context);
                        handedOverUidRef.current = nextUid;
                        onHandover(fromSlot);
                        resetChain(chains[fromSlot], context);
                        setLoudness(chains[fromSlot], 1);
                    },
                    (delay + duration) * 1000,
                ),
            );

            runningRef.current = { fromSlot, nextElement, timers };
            logger.info('Smart fade transition', {
                duration: Math.round(duration * 10) / 10,
                type: transition.type,
            });
            return true;
        },
        [cancel, getChains, getElement, next?._uniqueId, num],
    );

    // Called on every progress tick of the playing slot. Returns true while smart fade
    // owns the transition; false means the caller should run its fallback crossfade.
    const onProgress = useCallback(
        (slot: Slot, currentTime: number) => {
            if (runningRef.current) return true;
            const plan = planRef.current;
            if (!enabled || slot !== num || !plan || plan.fromUid !== current?._uniqueId) {
                return false;
            }
            if (plan.kind !== 'ready') return false;

            const { start: at } = plan.transition;
            const rate = getElement(slot)?.playbackRate || 1;
            if (currentTime > at + 0.3) {
                // Seeked past the cue: let the fallback crossfade handle the song end.
                planRef.current = { ...plan, kind: 'failed' };
                return false;
            }
            if (currentTime >= at - SCHEDULE_LEAD_S) {
                let started = false;
                try {
                    started = start(plan.transition, (at - currentTime) / rate);
                } catch (error) {
                    logger.warn('Smart fade transition could not be scheduled', {
                        error: String(error),
                    });
                    const chains = getChains();
                    if (chains) {
                        resetChain(chains[1], chains[1].fader.context);
                        resetChain(chains[2], chains[2].fader.context);
                    }
                }
                if (!started) {
                    planRef.current = { ...plan, kind: 'failed' };
                    return false;
                }
            }
            return true;
        },
        [current?._uniqueId, enabled, getChains, getElement, num, start],
    );

    const input = useCallback(
        (slot: Slot): AudioNode | null => getChains()?.[slot].input ?? null,
        [getChains],
    );

    return useMemo(() => ({ cancel, input, onProgress }), [cancel, input, onProgress]);
};
