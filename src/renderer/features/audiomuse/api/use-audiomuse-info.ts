import { useQuery } from '@tanstack/react-query';

import { getAudioMuseInfo } from '/@/renderer/features/audiomuse/api/audiomuse-api';
import { useCurrentServerId } from '/@/renderer/store';

// AudioMuse-AI plugin info for the current server, or null when it has none.
export const useAudioMuseInfo = () => {
    const serverId = useCurrentServerId();
    const { data } = useQuery({
        queryFn: getAudioMuseInfo,
        queryKey: ['audiomuse', 'info', serverId],
        staleTime: Infinity,
    });
    return data ?? null;
};
