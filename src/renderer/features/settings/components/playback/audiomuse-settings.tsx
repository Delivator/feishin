import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { useAudioMuseInfo } from '/@/renderer/features/audiomuse/api/use-audiomuse-info';
import {
    SettingOption,
    SettingsSection,
} from '/@/renderer/features/settings/components/settings-section';
import {
    AUDIOMUSE_BRIDGE_SENSITIVITY,
    type AudioMuseBridgeSensitivity,
    useAudioMuseSettings,
    useSettingsStoreActions,
} from '/@/renderer/store/settings.store';
import { NumberInput } from '/@/shared/components/number-input/number-input';
import { SegmentedControl } from '/@/shared/components/segmented-control/segmented-control';
import { Switch } from '/@/shared/components/switch/switch';

export const AudioMuseSettings = memo(() => {
    const { t } = useTranslation();
    const settings = useAudioMuseSettings();
    const { setSettings } = useSettingsStoreActions();

    const info = useAudioMuseInfo();

    // Only shown when the server has the AudioMuse-AI Jellyfin plugin.
    if (!info) return null;

    const bridgeOff = !settings.bridge.enabled;

    const options: SettingOption[] = [
        {
            control: (
                <Switch
                    aria-label={t('setting.audiomuse_bridge')}
                    checked={settings.bridge.enabled}
                    onChange={(e) =>
                        setSettings({
                            playback: {
                                audiomuse: { bridge: { enabled: e.currentTarget.checked } },
                            },
                        })
                    }
                />
            ),
            description: t('setting.audiomuse_bridge_description'),
            title: t('setting.audiomuse_bridge'),
        },
        {
            control: (
                <SegmentedControl
                    data={[
                        {
                            label: t('setting.audiomuse_bridgeSensitivity_relaxed'),
                            value: AUDIOMUSE_BRIDGE_SENSITIVITY.RELAXED,
                        },
                        {
                            label: t('setting.audiomuse_bridgeSensitivity_balanced'),
                            value: AUDIOMUSE_BRIDGE_SENSITIVITY.BALANCED,
                        },
                        {
                            label: t('setting.audiomuse_bridgeSensitivity_strict'),
                            value: AUDIOMUSE_BRIDGE_SENSITIVITY.STRICT,
                        },
                    ]}
                    disabled={bridgeOff}
                    onChange={(value) =>
                        setSettings({
                            playback: {
                                audiomuse: {
                                    bridge: { sensitivity: value as AudioMuseBridgeSensitivity },
                                },
                            },
                        })
                    }
                    size="sm"
                    value={settings.bridge.sensitivity}
                    w="100%"
                />
            ),
            description: t('setting.audiomuse_bridgeSensitivity_description'),
            indent: true,
            title: t('setting.audiomuse_bridgeSensitivity'),
        },
        {
            control: (
                <NumberInput
                    aria-label={t('setting.audiomuse_bridgeMaxNext')}
                    disabled={bridgeOff}
                    hideControls={false}
                    max={5}
                    min={0}
                    onChange={(value) =>
                        setSettings({
                            playback: { audiomuse: { bridge: { maxSongsNext: Number(value) } } },
                        })
                    }
                    value={settings.bridge.maxSongsNext}
                    width={75}
                />
            ),
            description: t('setting.audiomuse_bridgeMaxNext_description'),
            indent: true,
            title: t('setting.audiomuse_bridgeMaxNext'),
        },
        {
            control: (
                <NumberInput
                    aria-label={t('setting.audiomuse_bridgeMaxLast')}
                    disabled={bridgeOff}
                    hideControls={false}
                    max={10}
                    min={0}
                    onChange={(value) =>
                        setSettings({
                            playback: { audiomuse: { bridge: { maxSongsLast: Number(value) } } },
                        })
                    }
                    value={settings.bridge.maxSongsLast}
                    width={75}
                />
            ),
            description: t('setting.audiomuse_bridgeMaxLast_description'),
            indent: true,
            title: t('setting.audiomuse_bridgeMaxLast'),
        },
        {
            control: (
                <NumberInput
                    aria-label={t('setting.audiomuse_smartFadeMaxIntroSkip')}
                    hideControls={false}
                    max={30}
                    min={0}
                    onChange={(value) =>
                        setSettings({
                            playback: {
                                audiomuse: { smartFade: { maxIntroSkip: Number(value) } },
                            },
                        })
                    }
                    suffix=" s"
                    value={settings.smartFade.maxIntroSkip}
                    width={75}
                />
            ),
            description: t('setting.audiomuse_smartFadeMaxIntroSkip_description'),
            title: t('setting.audiomuse_smartFadeMaxIntroSkip'),
        },
    ];

    return <SettingsSection options={options} title={t('setting.audiomuse')} />;
});
