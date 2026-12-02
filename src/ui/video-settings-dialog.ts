import { BooleanInput, Button, Container, Element, Label, SelectInput, VectorInput } from '@playcanvas/pcui';

import type { Events } from '../events';
import type { VideoCodecChoice, VideoSettings } from '../video-config';
import { buildVideoEncoderConfig } from '../video-config';

import { i18n } from './localization';
import sceneExport from './svg/export.svg';

type ResolutionOption = {
    v: string;
    t: string;
};

// 360 output is 2:1 equirectangular. Encoder support for each preset is
// detected dynamically because maximum dimensions vary by device and browser.
const equirectResolutions: ResolutionOption[] = [
    { v: '360-1k', t: '1024x512' },
    { v: '360-2k', t: '2048x1024' },
    { v: '360-4k', t: '3840x1920' },
    { v: '360-4096', t: '4096x2048' },
    { v: '360-8k', t: '7680x3840' },
    { v: '360-8192', t: '8192x4096' }
];

const widths: Record<string, number> = {
    '360-1k': 1024,
    '360-2k': 2048,
    '360-4k': 3840,
    '360-4096': 4096,
    '360-8k': 7680,
    '360-8192': 8192
};

const heights: Record<string, number> = {
    '360-1k': 512,
    '360-2k': 1024,
    '360-4k': 1920,
    '360-4096': 2048,
    '360-8k': 3840,
    '360-8192': 4096
};

const frameRates: Record<string, number> = {
    '12': 12,
    '15': 15,
    '24': 24,
    '25': 25,
    '30': 30,
    '48': 48,
    '60': 60,
    '120': 120
};

// Bits per pixel per frame for different quality settings.
const bppfs: Record<string, number> = {
    low: 0.001,
    medium: 0.01,
    high: 0.1,
    ultra: 1
};

// Scale down higher resolutions (matched by pixel count).
const bppfFactors: Record<string, number> = {
    '360-1k': 1,
    '360-2k': 1 / 3,
    '360-4k': 1 / 5,
    '360-4096': 1 / 5,
    '360-8k': 1 / 7,
    '360-8192': 1 / 7
};

// the same scale for any size: the factor of the smallest of 540p, 720p,
// 1080p, 1440p and 4K holding as many pixels, else 8K's
const bppfFactorFor = (width: number, height: number) => {
    const tiers: [number, number][] = [
        [960 * 540, 1],
        [1280 * 720, 1 / 2],
        [1920 * 1080, 1 / 3],
        [2560 * 1440, 1 / 4],
        [3840 * 2160, 1 / 5]
    ];
    return tiers.find(([pixels]) => width * height <= pixels)?.[1] ?? 1 / 7;
};

const codecNames: Record<VideoCodecChoice, string> = {
    h264: 'H.264',
    h265: 'H.265/HEVC',
    vp9: 'VP9',
    av1: 'AV1'
};

const createSvg = (svgString: string, args = {}) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new Element({
        dom: new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement,
        ...args
    });
};

class VideoSettingsDialog extends Container {
    show: () => Promise<VideoSettings | null>;
    hide: () => void;
    destroy: () => void;

    constructor(events: Events, args = {}) {
        args = {
            ...args,
            id: 'video-settings-dialog',
            class: ['settings-dialog', 'blocks-shortcuts'],
            hidden: true,
            tabIndex: -1
        };

        super(args);

        const dialog = new Container({
            id: 'dialog'
        });

        // header

        const headerIcon = createSvg(sceneExport, { id: 'icon' });
        const headerText = new Label({ id: 'text' });
        i18n.bindText(headerText, () => i18n.t('popup.render-video.header').toUpperCase());
        const header = new Container({ id: 'header' });
        header.append(headerIcon);
        header.append(headerText);

        // projection

        const projectionLabel = new Label({ class: 'label' });
        i18n.bindText(projectionLabel, 'popup.render-video.projection');
        const projectionSelect = new SelectInput({
            class: 'select',
            defaultValue: 'standard',
            options: [
                { v: 'standard', t: 'Standard' },
                { v: 'equirect', t: '360° Equirectangular' }
            ]
        });
        i18n.bindOptions(projectionSelect, () => [
            { v: 'standard', t: i18n.t('popup.render-video.projection.standard') },
            { v: 'equirect', t: i18n.t('popup.render-video.projection.equirectangular') }
        ]);
        const projectionRow = new Container({ class: 'row' });
        projectionRow.append(projectionLabel);
        projectionRow.append(projectionSelect);

        // resolution: standard output takes the Render Preview's size (even, as
        // the encoders need), 360 output chooses a 2:1 equirectangular size

        let outputSize = { width: 1920, height: 1080 };
        const outputOption = (): ResolutionOption => ({
            v: 'output',
            t: `${outputSize.width & ~1}×${outputSize.height & ~1} · ${i18n.t('menu.render.preview')}`
        });

        const resolutionLabel = new Label({ class: 'label' });
        i18n.bindText(resolutionLabel, 'popup.render-video.resolution');
        const resolutionSelect = new SelectInput({
            class: 'select',
            defaultValue: 'output',
            options: [outputOption()]
        });
        const resolutionRow = new Container({ class: 'row' });
        resolutionRow.append(resolutionLabel);
        resolutionRow.append(resolutionSelect);

        // format

        const formatLabel = new Label({ class: 'label' });
        i18n.bindText(formatLabel, 'popup.render-video.format');
        const formatSelect = new SelectInput({
            class: 'select',
            defaultValue: 'mp4'
        });
        // a PNG sequence is written into a folder, which needs the File System Access API
        const canWriteSequence = !!window.showDirectoryPicker;
        i18n.bindOptions(formatSelect, () => [
            { v: 'mp4', t: 'MP4' },
            { v: 'webm', t: 'WebM' },
            { v: 'mov', t: 'MOV' },
            { v: 'mkv', t: 'MKV' },
            ...(canWriteSequence ? [{ v: 'png-sequence', t: i18n.t('popup.render-video.png-sequence') }] : [])
        ]);
        const formatRow = new Container({ class: 'row' });
        formatRow.append(formatLabel);
        formatRow.append(formatSelect);

        // codec

        const codecLabel = new Label({ class: 'label' });
        i18n.bindText(codecLabel, 'popup.render-video.codec');
        const codecSelect = new SelectInput({
            class: 'select',
            defaultValue: 'h264',
            options: [
                { v: 'h264', t: 'H.264' },
                { v: 'h265', t: 'H.265/HEVC' }
            ]
        });
        const codecRow = new Container({ class: 'row' });
        codecRow.append(codecLabel);
        codecRow.append(codecSelect);

        // Codec compatibility mapping
        const codecOptions: Record<string, { v: string; t: string }[]> = {
            mp4: [
                { v: 'h264', t: 'H.264' },
                { v: 'h265', t: 'H.265/HEVC' }
            ],
            webm: [
                { v: 'vp9', t: 'VP9' },
                { v: 'av1', t: 'AV1' }
            ],
            mov: [
                { v: 'h264', t: 'H.264' },
                { v: 'h265', t: 'H.265/HEVC' }
            ],
            mkv: [
                { v: 'h264', t: 'H.264' },
                { v: 'h265', t: 'H.265/HEVC' },
                { v: 'vp9', t: 'VP9' },
                { v: 'av1', t: 'AV1' }
            ]
        };

        // Update codec options when format changes
        const syncFormat = () => {
            const format = formatSelect.value as string;
            const options = codecOptions[format] || codecOptions.mp4;
            codecSelect.options = options;

            // Set default codec based on format
            if (format === 'webm') {
                codecSelect.value = 'vp9';
            } else {
                codecSelect.value = 'h264';
            }

            // a PNG sequence isn't encoded, and keeps alpha
            const sequence = format === 'png-sequence';
            codecRow.hidden = sequence;
            bitrateRow.hidden = sequence;
            transparentBgRow.hidden = !sequence;
        };

        // framerate

        const frameRateLabel = new Label({ class: 'label' });
        i18n.bindText(frameRateLabel, 'popup.render-video.frame-rate');
        const frameRateSelect = new SelectInput({
            class: 'select',
            defaultValue: '30',
            options: [
                { v: '12', t: '12 fps' },
                { v: '15', t: '15 fps' },
                { v: '24', t: '24 fps' },
                { v: '25', t: '25 fps' },
                { v: '30', t: '30 fps' },
                { v: '48', t: '48 fps' },
                { v: '60', t: '60 fps' },
                { v: '120', t: '120 fps' }
            ]
        });

        const frameRateRow = new Container({ class: 'row' });
        frameRateRow.append(frameRateLabel);
        frameRateRow.append(frameRateSelect);

        // bitrate

        const bitrateLabel = new Label({ class: 'label' });
        i18n.bindText(bitrateLabel, 'popup.render-video.bitrate');
        const bitrateSelect = new SelectInput({
            class: 'select',
            defaultValue: 'high',
            options: [
                { v: 'low', t: 'Low' },
                { v: 'medium', t: 'Medium' },
                { v: 'high', t: 'High' },
                { v: 'ultra', t: 'Ultra' }
            ]
        });
        const bitrateRow = new Container({ class: 'row' });
        bitrateRow.append(bitrateLabel);
        bitrateRow.append(bitrateSelect);

        // frame range

        const totalFrames = events.invoke('timeline.frames');
        const frameRangeLabel = new Label({ class: 'label' });
        i18n.bindText(frameRangeLabel, 'popup.render-video.frame-range');
        const frameRangeInput = new VectorInput({
            class: 'vector-input',
            dimensions: 2,
            min: 0,
            max: totalFrames - 1,
            precision: 0,
            value: [0, totalFrames - 1]
        });
        i18n.onChange(() => {
            frameRangeInput.placeholder = [
                i18n.t('popup.render-video.frame-range-first'),
                i18n.t('popup.render-video.frame-range-last')
            ];
        }, frameRangeInput);
        const frameRangeRow = new Container({ class: 'row' });
        frameRangeRow.append(frameRangeLabel);
        frameRangeRow.append(frameRangeInput);

        // Validate frame range
        frameRangeInput.on('change', (value: number[]) => {
            if (value[0] > value[1]) {
                frameRangeInput.value = [value[1], value[0]];
            }
        });

        // level horizon (360 only)

        const levelHorizonLabel = new Label({ class: 'label' });
        i18n.bindText(levelHorizonLabel, 'popup.render-video.level-horizon');
        const levelHorizonBoolean = new BooleanInput({ class: 'boolean', value: true });
        const levelHorizonRow = new Container({ class: 'row' });
        levelHorizonRow.append(levelHorizonLabel);
        levelHorizonRow.append(levelHorizonBoolean);

        // transparent background

        const transparentBgLabel = new Label({ class: 'label' });
        i18n.bindText(transparentBgLabel, 'popup.render-video.transparent-background');
        const transparentBgBoolean = new BooleanInput({ class: 'boolean', value: false });
        const transparentBgRow = new Container({ class: 'row' });
        transparentBgRow.append(transparentBgLabel);
        transparentBgRow.append(transparentBgBoolean);

        // only PNG sequences keep alpha, so the row shows for them alone (syncFormat)
        transparentBgRow.hidden = true;

        const activeResolutionOptions = () => {
            return projectionSelect.value === 'equirect' ? equirectResolutions : [outputOption()];
        };

        // sync the ui to the selected projection: 360 renders choose a 2:1
        // equirectangular size and gain a level horizon toggle
        const syncProjection = () => {
            const is360 = projectionSelect.value === 'equirect';
            resolutionSelect.options = activeResolutionOptions();
            resolutionSelect.value = is360 ? '360-4k' : 'output';
            resolutionSelect.enabled = is360;
            levelHorizonRow.hidden = !is360;
        };

        // content

        const content = new Container({ id: 'content' });
        content.append(projectionRow);
        content.append(resolutionRow);
        content.append(formatRow);
        content.append(codecRow);
        content.append(frameRateRow);
        content.append(bitrateRow);
        content.append(frameRangeRow);
        content.append(levelHorizonRow);
        content.append(transparentBgRow);

        const compatibilityMessage = new Label({
            class: 'video-compatibility-message',
            hidden: true
        });
        compatibilityMessage.dom.setAttribute('aria-live', 'polite');
        compatibilityMessage.dom.setAttribute('role', 'status');
        content.append(compatibilityMessage);

        // footer

        const footer = new Container({ id: 'footer' });

        const cancelButton = new Button({
            class: 'button'
        });
        i18n.bindText(cancelButton, 'panel.render.cancel');

        const okButton = new Button({
            class: 'button'
        });
        i18n.bindText(okButton, 'panel.render.ok');

        footer.append(cancelButton);
        footer.append(okButton);

        dialog.append(header);
        dialog.append(content);
        dialog.append(footer);

        this.append(dialog);

        type ProbeState = 'idle' | 'checking' | 'ready' | 'unavailable' | 'error';

        let probeGeneration = 0;
        let checkingTimer: ReturnType<typeof setTimeout> | null = null;
        let checkingVisible = false;
        let probeState: ProbeState = 'idle';
        let supportByResolution = new Map<string, boolean>();

        const dimensionsFor = (resolution: string) => {
            if (resolution === 'output') {
                return { width: outputSize.width & ~1, height: outputSize.height & ~1 };
            }
            return { width: widths[resolution], height: heights[resolution] };
        };

        const encodingSettingsFor = (resolution: string) => {
            const { width, height } = dimensionsFor(resolution);
            const frameRate = frameRates[frameRateSelect.value as string];
            const bppf =
                bppfs[bitrateSelect.value as string] * (bppfFactors[resolution] ?? bppfFactorFor(width, height));

            return {
                codec: codecSelect.value as VideoCodecChoice,
                width,
                height,
                frameRate,
                // bitrate (bps) = 100m * (width x height x frame rate x bppf) / 1m
                bitrate: Math.floor(10 * width * height * frameRate * bppf)
            };
        };

        const formatResolution = (resolution: string) => {
            const { width, height } = dimensionsFor(resolution);
            return `${width}×${height}`;
        };

        const clearCheckingTimer = () => {
            if (checkingTimer !== null) {
                clearTimeout(checkingTimer);
                checkingTimer = null;
            }
        };

        type CompatibilityMessageType = 'info' | 'warning' | 'error';

        const setCompatibilityMessage = (text: string, type: CompatibilityMessageType = 'info') => {
            compatibilityMessage.text = text;
            compatibilityMessage.hidden = !text;
            compatibilityMessage.class.remove('warning', 'error');
            if (type !== 'info') {
                compatibilityMessage.class.add(type);
            }
        };

        const compatibilityDescription = () => {
            const codec = codecSelect.value as VideoCodecChoice;
            return {
                resolution: formatResolution(resolutionSelect.value as string),
                codec: codecNames[codec],
                frameRate: frameRates[frameRateSelect.value as string],
                bitrate: i18n.t(`popup.render-video.bitrate-value.${bitrateSelect.value}`)
            };
        };

        const updateCompatibilityUI = () => {
            const options = activeResolutionOptions();
            const selected = resolutionSelect.value as string;
            const disabledOptions: Record<string, string> = {};

            if (probeState === 'ready') {
                for (const option of options) {
                    // Keep an already-selected unsupported resolution visible so
                    // changing another setting never silently downgrades output.
                    if (option.v !== selected && supportByResolution.get(option.v) === false) {
                        disabledOptions[option.v] =
                            `${formatResolution(option.v)} — ${i18n.t('popup.render-video.compatibility.option-disabled')}`;
                    }
                }
            } else if (probeState === 'unavailable' || probeState === 'error') {
                for (const option of options) {
                    if (option.v !== selected) {
                        disabledOptions[option.v] =
                            `${formatResolution(option.v)} — ${i18n.t('popup.render-video.compatibility.option-unavailable')}`;
                    }
                }
            }
            resolutionSelect.disabledOptions = disabledOptions;

            if (probeState === 'checking') {
                okButton.disabled = true;
                setCompatibilityMessage(checkingVisible ? i18n.t('popup.render-video.compatibility.checking') : '');
                return;
            }

            if (probeState === 'unavailable') {
                okButton.disabled = true;
                setCompatibilityMessage(i18n.t('popup.render-video.compatibility.unavailable'), 'error');
                return;
            }

            if (probeState === 'error') {
                okButton.disabled = true;
                setCompatibilityMessage(i18n.t('popup.render-video.compatibility.check-failed'), 'error');
                return;
            }

            if (probeState !== 'ready') {
                okButton.disabled = true;
                setCompatibilityMessage('');
                return;
            }

            const selectedSupported = supportByResolution.get(selected) === true;
            okButton.disabled = !selectedSupported;

            const unsupportedCount = options.filter((option) => supportByResolution.get(option.v) === false).length;
            if (selectedSupported && unsupportedCount === 0) {
                setCompatibilityMessage('');
                return;
            }

            const description = compatibilityDescription();
            const workarounds = i18n.t('popup.render-video.compatibility.workarounds');

            if (!selectedSupported) {
                const selectedPixels = dimensionsFor(selected).width * dimensionsFor(selected).height;
                const fallback = options
                    .filter((option) => {
                        const dimensions = dimensionsFor(option.v);
                        return (
                            supportByResolution.get(option.v) === true &&
                            dimensions.width * dimensions.height < selectedPixels
                        );
                    })
                    .sort((a, b) => {
                        const aDimensions = dimensionsFor(a.v);
                        const bDimensions = dimensionsFor(b.v);
                        return bDimensions.width * bDimensions.height - aDimensions.width * aDimensions.height;
                    })[0];

                let message = i18n.t('popup.render-video.compatibility.unsupported', description);
                if (fallback) {
                    message += ` ${i18n.t('popup.render-video.compatibility.fallback', {
                        resolution: formatResolution(fallback.v)
                    })}`;
                }
                setCompatibilityMessage(`${message} ${workarounds}`, 'error');
                return;
            }

            const message = i18n.t('popup.render-video.compatibility.some-disabled', {
                codec: description.codec,
                frameRate: description.frameRate,
                bitrate: description.bitrate
            });
            setCompatibilityMessage(`${message} ${workarounds}`, 'warning');
        };

        const refreshEncoderSupport = async () => {
            const generation = ++probeGeneration;
            clearCheckingTimer();
            checkingVisible = false;
            probeState = 'checking';
            supportByResolution = new Map();
            updateCompatibilityUI();

            // a PNG sequence needs no encoder, only a render target the gpu can allocate
            const sequence = formatSelect.value === 'png-sequence';

            if (!sequence && typeof VideoEncoder === 'undefined') {
                probeState = 'unavailable';
                updateCompatibilityUI();
                return;
            }

            checkingTimer = setTimeout(() => {
                if (generation === probeGeneration && probeState === 'checking') {
                    checkingVisible = true;
                    updateCompatibilityUI();
                }
            }, 150);

            try {
                // the offscreen and equirect render targets allocate textures
                // at the output size, so resolutions beyond the device texture
                // limit can never render even when the encoder supports them
                const maxTextureSize = (events.invoke('render.maxTextureSize') as number) ?? Infinity;

                const results = await Promise.all(
                    activeResolutionOptions().map(async (option) => {
                        const { width, height } = dimensionsFor(option.v);
                        if (Math.max(width, height) > maxTextureSize) {
                            return [option.v, false] as const;
                        }
                        if (sequence) {
                            return [option.v, true] as const;
                        }

                        const config = buildVideoEncoderConfig(encodingSettingsFor(option.v));
                        const support = await VideoEncoder.isConfigSupported(config);
                        return [option.v, support.supported] as const;
                    })
                );

                if (generation !== probeGeneration) {
                    return;
                }

                supportByResolution = new Map(results);
                probeState = 'ready';
            } catch (error) {
                if (generation !== probeGeneration) {
                    return;
                }

                console.warn('failed to determine video encoder support', error);
                probeState = 'error';
            } finally {
                if (generation === probeGeneration) {
                    clearCheckingTimer();
                    updateCompatibilityUI();
                }
            }
        };

        const requestEncoderSupportRefresh = () => {
            if (!this.hidden) {
                refreshEncoderSupport();
            }
        };

        projectionSelect.on('change', () => {
            syncProjection();
            requestEncoderSupportRefresh();
        });
        formatSelect.on('change', () => {
            syncFormat();
            requestEncoderSupportRefresh();
        });
        codecSelect.on('change', requestEncoderSupportRefresh);
        frameRateSelect.on('change', requestEncoderSupportRefresh);
        bitrateSelect.on('change', requestEncoderSupportRefresh);
        resolutionSelect.on('change', updateCompatibilityUI);
        i18n.onChange(updateCompatibilityUI, compatibilityMessage);

        syncProjection();

        // handle key bindings for enter and escape

        let onCancel: () => void;
        let onOK: () => void;

        cancelButton.on('click', () => onCancel());
        okButton.on('click', () => onOK());

        const keydown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onCancel();
            }
        };

        // reset UI and configure for current state
        const reset = () => {
            const totalFrames = events.invoke('timeline.frames');
            frameRangeInput.max = totalFrames - 1;
            frameRangeInput.value = [0, totalFrames - 1];
        };

        // function implementations

        this.show = () => {
            reset();

            // the Render Preview's size may have changed (a chosen 360 size stays)
            outputSize = events.invoke('render.outputSize');
            if (projectionSelect.value !== 'equirect') {
                syncProjection();
            }

            this.hidden = false;
            document.addEventListener('keydown', keydown);
            this.dom.focus();
            refreshEncoderSupport();

            return new Promise<VideoSettings | null>((resolve) => {
                onCancel = () => {
                    resolve(null);
                };

                onOK = () => {
                    if (okButton.disabled) {
                        return;
                    }

                    const is360 = projectionSelect.value === 'equirect';
                    const encodingSettings = encodingSettingsFor(resolutionSelect.value as string);
                    const frameRange = frameRangeInput.value as number[];

                    const videoSettings: VideoSettings = {
                        startFrame: frameRange[0],
                        endFrame: frameRange[1],
                        ...encodingSettings,
                        transparentBg: formatSelect.value === 'png-sequence' && transparentBgBoolean.value,
                        format: formatSelect.value as VideoSettings['format'],
                        projection: (is360 ? 'equirect' : 'standard') as 'standard' | 'equirect',
                        levelHorizon: is360 && levelHorizonBoolean.value
                    };

                    resolve(videoSettings);
                };
            }).finally(() => {
                document.removeEventListener('keydown', keydown);
                this.hide();
            });
        };

        this.hide = () => {
            probeGeneration++;
            clearCheckingTimer();
            probeState = 'idle';
            checkingVisible = false;
            supportByResolution = new Map();
            resolutionSelect.disabledOptions = {};
            setCompatibilityMessage('');
            this.hidden = true;
        };

        this.destroy = () => {
            this.hide();
            super.destroy();
        };
    }
}

export { VideoSettingsDialog };
