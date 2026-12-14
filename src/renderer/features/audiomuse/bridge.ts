import i18n from '/@/i18n/i18n';
import {
    audioMuseApi,
    hasAudioMuseEndpoint,
} from '/@/renderer/features/audiomuse/api/audiomuse-api';
import { usePlayerStoreBase, useSettingsStore } from '/@/renderer/store';
import { logger } from '/@/renderer/utils/logger';
import { toast } from '/@/shared/components/toast/toast';
import { Song } from '/@/shared/types/domain-types';
import { Play, PlayerShuffle } from '/@/shared/types/types';

// "Smart bridge": when a song is queued that sounds very different from the song it
// will follow, AudioMuse-AI's find_path picks a few songs that ease from one into the other.

// Sonic distance above which two neighbouring songs get a bridge. Measured on a real
// library: ~0.05 similar songs, ~0.13 same artist, 0.3-0.6 across genres.
const SENSITIVITY_THRESHOLD = { balanced: 0.25, relaxed: 0.35, strict: 0.18 } as const;

// Aim for at most this distance per step; 0.2 needed 2 songs from pop to metalcore.
const TARGET_STEP = 0.2;

export const snapshotQueue = () => new Set(Object.keys(usePlayerStoreBase.getState().queue.songs));

// Call with the queue's unique ids from before the song was added.
export const bridgeAddedSong = async (args: {
    before: Set<string>;
    fetchSongs: (ids: string[]) => Promise<Song[]>;
    song: Song;
    type: Play;
}) => {
    const { before, fetchSongs, song, type } = args;
    const settings = useSettingsStore.getState().playback.audiomuse.bridge;
    const maxSongs = type === Play.NEXT ? settings.maxSongsNext : settings.maxSongsLast;

    if (!settings.enabled || maxSongs < 1) return;
    if (type !== Play.NEXT && type !== Play.LAST) return;
    // With shuffle on, the play order is random, so there is no neighbour to bridge from.
    if (usePlayerStoreBase.getState().player.shuffle !== PlayerShuffle.NONE) return;
    if (!(await hasAudioMuseEndpoint('GET /AudioMuseAI/find_path'))) return;

    const findNeighbours = () => {
        const { queue } = usePlayerStoreBase.getState();
        const index = queue.default.findIndex(
            (uid) => !before.has(uid) && queue.songs[uid]?.id === song.id,
        );
        if (index < 1) return null;
        return { previous: queue.songs[queue.default[index - 1]], target: queue.default[index] };
    };

    const neighbours = findNeighbours();
    if (!neighbours?.previous || neighbours.previous.id === song.id) return;
    const { previous, target } = neighbours;

    try {
        const distance = await audioMuseApi.getDistance(previous.id, song.id);
        if (distance < SENSITIVITY_THRESHOLD[settings.sensitivity]) return;

        const count = Math.min(maxSongs, Math.max(1, Math.ceil(distance / TARGET_STEP) - 1));
        const { path } = await audioMuseApi.findPath(previous.id, song.id, count + 2);

        const queued = new Set(
            Object.values(usePlayerStoreBase.getState().queue.songs).map((s) => s.id),
        );
        const ids = path
            .slice(1, -1)
            .map((s) => s.item_id)
            .filter((id) => !queued.has(id));
        if (ids.length === 0) return;

        const fetched = await fetchSongs(ids);
        const byId = new Map(fetched.map((s) => [s.id, s]));
        const bridge = ids.map((id) => byId.get(id)).filter((s): s is Song => Boolean(s));
        if (bridge.length === 0) return;

        // The queue may have changed while AudioMuse-AI was thinking.
        const now = findNeighbours();
        if (now?.target !== target || now.previous?._uniqueId !== previous._uniqueId) return;

        usePlayerStoreBase.getState().addToQueueByUniqueId(bridge, target, 'top');
        logger.info('AudioMuse-AI bridge added', { count: bridge.length, distance });
        toast.info({
            message: i18n.t('player.audiomuseBridgeAdded', {
                count: bridge.length,
                song: song.name,
            }) as string,
        });
    } catch (error) {
        logger.warn('AudioMuse-AI bridge failed', { error: String(error) });
    }
};
