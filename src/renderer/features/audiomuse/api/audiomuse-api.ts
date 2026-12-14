import axios from 'axios';

import { createAuthHeader } from '/@/renderer/api/jellyfin/jellyfin-api';
import { useAuthStore } from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { getServerUrl } from '/@/renderer/utils/normalize-server-url';
import { ServerType } from '/@/shared/types/domain-types';

// Client for the AudioMuse-AI Jellyfin plugin (https://github.com/NeptuneHub/audiomuse-ai-plugin).
// The plugin proxies the AudioMuse-AI API 1:1 under /AudioMuseAI on the Jellyfin server and
// accepts the regular Jellyfin auth header, so no extra configuration is needed.

export type AudioMuseInfo = {
    AvailableEndpoints: string[];
    Version: string;
};

export type AudioMusePathSong = {
    author?: string;
    item_id: string;
    title?: string;
};

export type AudioMuseSmartFadeCue = {
    duration_seconds: number;
    fade_in_seconds: null | number;
    fade_out_seconds: null | number;
    item_id: string;
};

export type AudioMuseTransition = {
    duration: number;
    filters: { bass_hz: number; high_hz: number; mid_hz: number; mid_q: number };
    from: AudioMuseTransitionSide;
    middle: number;
    start: number;
    step: number;
    to: AudioMuseTransitionSide & {
        continue_from: number;
        highpass_hz: Curve | null;
        start: number;
    };
    type: string;
};

export type AudioMuseTransitionSide = {
    bass_db: Curve;
    gain: number;
    high_db: Curve;
    mid_db: Curve;
    speed: Curve;
    volume: Curve;
};

type Curve = number[];

const getJellyfinServer = () => {
    const server = useAuthStore.getState().currentServer;
    if (!server || server.type !== ServerType.JELLYFIN || !server.credential) return null;
    return server;
};

const request = async <T>(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; params?: Record<string, unknown>; signal?: AbortSignal } = {},
): Promise<T> => {
    const server = getJellyfinServer();
    if (!server) throw new Error('AudioMuse-AI requires a Jellyfin server');

    const res = await axios.request<T>({
        data: options.body,
        headers: {
            Authorization: createAuthHeader().concat(`, Token="${server.credential}"`),
            'Content-Type': 'application/json',
        },
        method,
        params: options.params,
        signal: options.signal,
        url: `${getServerUrl(server)}/AudioMuseAI/${path}`,
    });
    return res.data;
};

let infoCache: null | { promise: Promise<AudioMuseInfo | null>; serverId: string } = null;

// Resolves to null when the server has no AudioMuse-AI plugin. Cached per server.
export const getAudioMuseInfo = (): Promise<AudioMuseInfo | null> => {
    const server = getJellyfinServer();
    if (!server) return Promise.resolve(null);
    if (infoCache?.serverId === server.id) return infoCache.promise;

    const promise = request<AudioMuseInfo>('GET', 'info').catch((error) => {
        logger.info('AudioMuse-AI plugin not available', { error: String(error) });
        if (infoCache?.serverId === server.id) infoCache = null;
        return null;
    });
    infoCache = { promise, serverId: server.id };
    return promise;
};

export const hasAudioMuseEndpoint = async (endpoint: string) => {
    const info = await getAudioMuseInfo();
    return Boolean(info?.AvailableEndpoints.includes(endpoint));
};

export const audioMuseApi = {
    // Songs connecting start to end, both included. maxSteps counts the whole path.
    findPath: (startId: string, endId: string, maxSteps: number, signal?: AbortSignal) =>
        request<{ path: AudioMusePathSong[]; total_distance: number }>('GET', 'find_path', {
            params: {
                end_song_id: endId,
                max_steps: maxSteps,
                path_fix_size: true,
                start_song_id: startId,
            },
            signal,
        }),

    // Sonic distance between two songs (cosine: ~0.05 similar, ~0.13 same artist, 0.3+ other genre).
    getDistance: async (startId: string, endId: string, signal?: AbortSignal) => {
        const res = await audioMuseApi.findPath(startId, endId, 0, signal);
        return res.total_distance;
    },

    getSmartFade: (itemIds: string[], keepOrder: boolean, signal?: AbortSignal) =>
        request<{ count: number; results: AudioMuseSmartFadeCue[] }>(
            'POST',
            'recording_search/smart_fade',
            { body: { item_ids: itemIds, keep_order: keepOrder }, signal },
        ),

    getTransition: (
        args: { fromId: string; in: number; out: number; toId: string },
        signal?: AbortSignal,
    ) =>
        request<AudioMuseTransition>('GET', 'recording_search/transition', {
            params: { from_id: args.fromId, in: args.in, out: args.out, to_id: args.toId },
            signal,
        }),
};
