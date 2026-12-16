import { WebPCodec } from '@playcanvas/splat-transform';
import {
    BufferTarget,
    EncodedPacket,
    EncodedVideoPacketSource,
    MkvOutputFormat,
    MovOutputFormat,
    Mp4OutputFormat,
    Output,
    StreamTarget,
    WebMOutputFormat
} from 'mediabunny';
import { path } from 'playcanvas';
import type { Color, Vec3 } from 'playcanvas';

import type { TrackPose } from './camera-poses';
import { ElementType } from './element';
import type { Events } from './events';
import type { LensSettings } from './lens';
import { encodePng } from './png-writer';
import { ReferenceRenderer } from './reference-renderer';
import type { CameraPose, ReferenceProjection, ReferenceSampling } from './reference-renderer';
import { compositeOverBackdrop, loadBackdropImage, renderBackdrop } from './render-backdrop';
import type { BackdropImage } from './render-backdrop';
import type { Scene } from './scene';
import { injectSphericalMetadata } from './spherical-metadata';
import type { Splat } from './splat';
import { i18n } from './ui/localization';
import type { VideoSettings } from './video-config';
import { buildVideoEncoderConfig, getVideoCodecType } from './video-config';

// Lookup maps for video output format and codec configuration
const FORMAT_CONFIG: Record<
    string,
    {
        create: (streaming: boolean) => Mp4OutputFormat | MovOutputFormat | MkvOutputFormat | WebMOutputFormat;
        extension: string;
    }
> = {
    mp4: {
        create: (streaming) => new Mp4OutputFormat({ fastStart: streaming ? false : 'in-memory' }),
        extension: 'mp4'
    },
    webm: { create: () => new WebMOutputFormat(), extension: 'webm' },
    mov: {
        create: (streaming) => new MovOutputFormat({ fastStart: streaming ? false : 'in-memory' }),
        extension: 'mov'
    },
    mkv: { create: () => new MkvOutputFormat(), extension: 'mkv' }
};

// backpressure high-water mark for the encoder queue and pending muxer writes
const MAX_QUEUE_SIZE = 5;

type ImageSettings = {
    width: number;
    height: number;
    transparentBg: boolean;
    format: 'png' | 'jpeg' | 'webp';
    quality?: number; // 0..1, jpeg only
    projection?: 'standard' | 'equirect';
    levelHorizon?: boolean;
};

const removeExtension = (filename: string) => {
    return filename.substring(0, filename.length - path.getExtension(filename).length);
};

const isInvalidFilenameChar = (char: string) => {
    return /[<>:"/\\|?*]/.test(char) || char.charCodeAt(0) < 32;
};

const sanitizeFilename = (filename: string) => {
    const sanitized = Array.from(filename, (char) => (isInvalidFilenameChar(char) ? '_' : char))
        .join('')
        .trim();
    return sanitized.length > 0 ? sanitized : 'supersplat';
};

// extract a plain filename from url-style names (e.g. splats imported via ?load=)
const getImportedFilename = (filename: string) => {
    const trimmed = filename.split(/[?#]/)[0];

    if (trimmed.includes('://') || trimmed.startsWith('blob:')) {
        try {
            return path.getBasename(new URL(trimmed).pathname);
        } catch {
            // fall through to the raw filename below
        }
    }

    return path.getBasename(trimmed);
};

const downloadFile = (
    data: ArrayBuffer | Uint8Array<ArrayBuffer>,
    filename: string,
    type = 'application/octet-stream'
) => {
    const blob = new Blob([data], { type });
    const url = window.URL.createObjectURL(blob);
    const el = document.createElement('a');
    el.download = filename;
    el.href = url;
    el.click();
    window.URL.revokeObjectURL(url);
};

const registerRenderEvents = (scene: Scene, events: Events) => {
    let webpCodec: WebPCodec;

    // default base filename for rendered output: the project document name if
    // set, otherwise the first visible splat's name
    const baseFilename = () => {
        const docName = events.invoke('doc.name');
        const splats = (scene.getElementsByType(ElementType.splat) as Splat[]).filter((splat) => splat.visible);
        const source = docName || (splats[0]?.name ?? 'supersplat');
        return sanitizeFilename(removeExtension(getImportedFilename(source)));
    };

    events.function('render.baseFilename', baseFilename);

    // largest render target dimension the device supports; used by the render
    // dialogs to disable resolutions the gpu cannot produce
    events.function('render.maxTextureSize', () => scene.graphicsDevice.maxTextureSize);

    // The 360 background: an equirectangular image drawn behind the splats in
    // the viewport, the render preview and the image and video exports, turned about the vertical axis by a rotation in degrees. The document
    // saves the image's file and the rotation.
    let backdropImage: BackdropImage | null = null;
    // the file the image was decoded from, as the document stores it
    let backdropFile: File | null = null;
    let backdropRotation = 0;

    events.function('render.backgroundImage', () => backdropImage?.name ?? null);
    events.function('render.backgroundRotation', () => backdropRotation);

    // set the image from a file the browser can decode, or clear it with null
    events.function('render.setBackgroundImage', async (file: File | null) => {
        try {
            backdropImage = file ? await loadBackdropImage(file) : null;
            backdropFile = file;
        } catch (error) {
            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('panel.render-preview.background-image'),
                message: `'${(error as Error).message ?? error}'`
            });
            return false;
        }
        scene.backdrop.setImage(backdropImage);
        events.fire('render.backgroundImage', backdropImage?.name ?? null);
        return true;
    });

    events.on('render.setBackgroundRotation', (degrees: number) => {
        if (!Number.isFinite(degrees) || degrees === backdropRotation) return;
        backdropRotation = degrees;
        scene.backdrop.setRotation(degrees);
        events.fire('render.backgroundRotation', degrees);
    });

    // The background isn't an edit, so it counts as unsaved against what the
    // document last saved or loaded (the rotation only matters with an image)
    let savedBackdrop = { file: backdropFile, rotation: backdropRotation };
    const markBackdropSaved = () => {
        savedBackdrop = { file: backdropFile, rotation: backdropRotation };
    };
    events.on('doc.saved', markBackdropSaved);
    events.function('render.backgroundDirty', () => {
        return backdropFile !== savedBackdrop.file || (!!backdropFile && backdropRotation !== savedBackdrop.rotation);
    });

    // the document's background: the image's file and its rotation, or null
    events.function('docSerialize.background', () => {
        return backdropFile ? { file: backdropFile, rotation: backdropRotation } : null;
    });

    // a null file clears the background (synchronously, for a document reset)
    events.function('docDeserialize.background', async (file: File | null, rotation = 0) => {
        const done = events.invoke('render.setBackgroundImage', file);
        events.fire('render.setBackgroundRotation', file ? rotation : 0);
        markBackdropSaved();
        await done;
        markBackdropSaved();
    });

    // The backdrop of one render: null when there is no image or the output
    // keeps its transparency. `over` composites a frame's pixels over the
    // image as `pose` sees it, into `out` (default a buffer of its own);
    // the image's view is kept while the pose object stays the same.
    const createBackdrop = (width: number, height: number, projection: ReferenceProjection, transparentBg: boolean) => {
        const image = transparentBg ? null : backdropImage;
        if (!image) return null;
        const rotation = backdropRotation;
        const layer = new Uint8Array(width * height * 3);
        let own: Uint8Array | null = null;
        let drawn: CameraPose | null = null;
        return {
            over: (pixels: Uint8Array, pose: CameraPose, out?: Uint8Array) => {
                if (drawn !== pose) {
                    renderBackdrop(image, rotation, pose, projection, width, height, layer);
                    drawn = pose;
                }
                own ??= out ? null : new Uint8Array(width * height * 4);
                return compositeOverBackdrop(pixels, layer, out ?? own);
            }
        };
    };

    // a reference renderer framed like the export: the editor's background
    // (alpha 0 when transparent, or to composite over the 360 background)
    // and its camera's projection
    const createReferenceRenderer = (width: number, height: number, is360: boolean, transparentBg: boolean) => {
        const bg = events.invoke('bgClr') as Color;
        const projection: ReferenceProjection = is360 ? 'equirect' : scene.camera.ortho ? 'ortho' : 'pinhole';
        return new ReferenceRenderer(scene, events, {
            width,
            height,
            projection,
            background: transparentBg ? { r: 0, g: 0, b: 0, a: 0 } : { r: bg.r, g: bg.g, b: bg.b, a: 1 }
        });
    };

    // how a reference render samples the camera's lens: its depth of field
    // (standard projections only) and the sample count; the shutter is passed
    // only when the camera moves across it
    const lensSampling = (quality: ReferenceSampling['quality'], projection: ReferenceProjection, motion: boolean) => {
        const lens = events.invoke('camera.lens') as LensSettings;
        const dof = lens.depthOfField && projection === 'pinhole';
        return {
            quality,
            fStop: dof ? lens.fStop : undefined,
            focusDistance: dof ? (events.invoke('camera.focusDistance') as number) : undefined,
            shutter: motion ? lens.shutterAngle / 360 : 0
        };
    };

    // The camera across the lens's shutter, centred on animation time
    // `center` (in frames). Only a camera on its animation track moves: the
    // shutter's poses are then the track's, evaluated without moving the
    // camera. A camera moved off the track counts as still, and every sample
    // is its current pose.
    const shutterPoses = (renderer: ReferenceRenderer, center: number, shutterFrames: number, level: boolean) => {
        const centerPose = renderer.currentPose(level);
        const trackPose = (frame: number) => events.invoke('camera.trackPose', frame) as TrackPose | null;
        const onTrack = (() => {
            const track = trackPose(center);
            const camera = events.invoke('camera.getPose');
            if (!track || !camera || (events.invoke('camera.poses') as unknown[]).length < 2) return false;
            // within a hair of the track's pose, relative to the viewing distance
            const tolerance = 1e-4 * Math.max(1e-3, track.position.distance(track.target));
            const off = (a: { x: number; y: number; z: number }, b: Vec3) =>
                Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > tolerance;
            // the field of view too: changing it keeps the position and target
            return (
                !off(camera.position, track.position) &&
                !off(camera.target, track.target) &&
                Math.abs(camera.fov - track.fov) <= 1e-3
            );
        })();
        const motion = shutterFrames > 0 && onTrack;
        const poseAt = (t: number): CameraPose => {
            if (!motion) return centerPose;
            return renderer.trackPose(trackPose(Math.max(0, center + (t - 0.5) * shutterFrames)), level);
        };
        return { poseAt, motion };
    };

    // The render preview: the current view through the reference renderer at
    // width x height (framed for that aspect as the image export frames it),
    // with the camera's lens: depth of field, and motion blur over one animation
    // frame's shutter when the camera is animated. The renderer and its
    // working buffers are kept between renders (rebuilt when the size or
    // background changes) until render.releasePreview.
    let previewRenderer: { renderer: ReferenceRenderer; key: string } | null = null;

    // onProgress receives the frame so far while it renders, with an estimate
    // of how far it has come (pixels reused: draw them before returning)
    type PreviewFrame = { pixels: Uint8Array; width: number; height: number; progress?: number };
    events.function(
        'render.preview',
        async (width: number, height: number, signal?: AbortSignal, onProgress?: (frame: PreviewFrame) => void) => {
            const projection: ReferenceProjection = scene.camera.ortho ? 'ortho' : 'pinhole';
            const bg = events.invoke('bgClr') as Color;
            const backdrop = createBackdrop(width, height, projection, false);
            const key = `${width}x${height} ${projection} ${bg.r},${bg.g},${bg.b} ${!!backdrop}`;
            if (previewRenderer?.key !== key) {
                previewRenderer?.renderer.destroy();
                previewRenderer = { renderer: createReferenceRenderer(width, height, false, !!backdrop), key };
            }
            const { renderer } = previewRenderer;
            const lens = events.invoke('camera.lens') as LensSettings;
            await renderer.sync();
            // the paused animation time, fractional after playback, where the camera is posed
            const center = events.invoke('timeline.time') as number;
            const { poseAt, motion } = shutterPoses(
                renderer,
                center,
                lens.motionBlur ? lens.shutterAngle / 360 : 0,
                true
            );
            // over the 360 background, as the camera sees it mid-shutter
            const pose = poseAt(0.5);
            const final = (pixels: Uint8Array) => backdrop?.over(pixels, pose) ?? pixels;
            const frame = await renderer.renderFrame(poseAt, lensSampling(lens.samples, projection, motion), {
                signal,
                onProgress:
                    onProgress &&
                    ((progress) =>
                        onProgress({ pixels: final(progress.pixels), width, height, progress: progress.progress }))
            });
            return { pixels: final(frame.pixels), width, height } as PreviewFrame;
        }
    );

    events.on('render.releasePreview', () => {
        previewRenderer?.renderer.destroy();
        previewRenderer = null;
    });

    // wait for postrender to fire
    const postRender = () => {
        return new Promise<boolean>((resolve, reject) => {
            const handle = scene.events.on('postrender', () => {
                handle.off();
                try {
                    resolve(true);
                } catch (error) {
                    reject(error);
                }
            });
        });
    };

    // wait for postrender, giving up on abort or after timeout ms (a hidden
    // tab stops rendering, so the frame may never come)
    const postRenderWithin = (signal: AbortSignal | undefined, timeout: number) => {
        return new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> = null;
            const done = (error?: Error) => {
                handle.off();
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                if (error) reject(error);
                else resolve();
            };
            const onAbort = () => done(new DOMException('The render was cancelled.', 'AbortError'));
            const handle = scene.events.on('postrender', () => done());
            if (Number.isFinite(timeout)) timer = setTimeout(() => done(new Error('render_timeout')), timeout);
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort);
        });
    };

    // options.signal and options.timeout bound the wait for the frame; without
    // them it waits for the next frame however long that takes
    events.function(
        'render.offscreen',
        async (
            width: number,
            height: number,
            options?: { signal?: AbortSignal; timeout?: number }
        ): Promise<Uint8Array> => {
            try {
                // start rendering to offscreen buffer only
                scene.camera.startOffscreenMode(width, height);
                scene.camera.renderOverlays = false;
                scene.gizmoLayer.enabled = false;
                scene.centersLayer.enabled = false;

                // render the next frame
                scene.forceRender = true;

                // for render to finish
                if (options) await postRenderWithin(options.signal, options.timeout ?? Infinity);
                else await postRender();

                // cpu-side buffer to read pixels into
                const data = new Uint8Array(width * height * 4);

                const { mainTarget, workTarget } = scene.camera;

                scene.dataProcessor.copyRt(mainTarget, workTarget);

                // read the rendered frame. the read must be immediate: nothing
                // submits the shared command encoder outside the frame, so a
                // deferred read maps the staging buffer before the copy above has
                // run and returns zeros.
                await workTarget.colorBuffer.read(0, 0, width, height, {
                    renderTarget: workTarget,
                    data,
                    immediate: true
                });

                // rows are read back top-down (0,0 at the top)
                return data;
            } finally {
                scene.camera.endOffscreenMode();
                scene.camera.renderOverlays = true;
                scene.gizmoLayer.enabled = true;
                scene.centersLayer.enabled = true;
                scene.camera.camera.clearColor.set(0, 0, 0, 0);
                scene.forceRender = true; // repaint the viewport with normal rendering
            }
        }
    );

    events.function('render.image', async (imageSettings: ImageSettings, fileStream?: FileSystemWritableFileStream) => {
        events.fire('startSpinner');

        try {
            const { width, height, transparentBg, format, quality, projection, levelHorizon } = imageSettings;
            const is360 = projection === 'equirect';

            // cpu-side buffer to read pixels into
            const data = new Uint8Array(width * height * 4);

            const backdrop = createBackdrop(
                width,
                height,
                is360 ? 'equirect' : scene.camera.ortho ? 'ortho' : 'pinhole',
                transparentBg
            );
            const renderer = createReferenceRenderer(width, height, is360, transparentBg || !!backdrop);
            // keep playback from swapping a sequence frame (and destroying the
            // resources the render binds) between its samples, and let a frame
            // already loading land before binding
            events.invoke('sequence.suspendPlayback');
            try {
                await events.invoke('sequence.idle');
                await renderer.sync();
                // the lens as the render preview uses it: depth of field, and
                // one animation frame's shutter when the camera moves
                const lens = events.invoke('camera.lens') as LensSettings;
                // the paused animation time, fractional after playback, where the camera is posed
                const center = events.invoke('timeline.time') as number;
                const level = levelHorizon ?? true;
                const shutter = lens.motionBlur ? lens.shutterAngle / 360 : 0;
                const { poseAt, motion } = shutterPoses(renderer, center, shutter, level);
                const sampling = lensSampling(lens.samples, renderer.projection, motion);
                const frame = await renderer.renderFrame(poseAt, sampling);
                data.set(frame.pixels);
                backdrop?.over(data, poseAt(0.5), data);
            } finally {
                renderer.destroy();
                events.invoke('sequence.resumePlayback');
            }

            let bytes: Uint8Array<ArrayBuffer>;
            let extension: string;
            let mimeType: string;

            if (format === 'png') {
                bytes = await encodePng(data, width, height);
                extension = 'png';
                mimeType = 'image/png';
            } else if (format === 'jpeg') {
                // jpeg has no alpha channel and canvas encoding flattens
                // transparent pixels toward black, so force full opacity
                for (let i = 3; i < data.length; i += 4) {
                    data[i] = 255;
                }

                const imageData = new ImageData(
                    new Uint8ClampedArray(data.buffer, data.byteOffset, data.length),
                    width,
                    height
                );
                let blob: Blob;
                if (typeof OffscreenCanvas !== 'undefined') {
                    const canvas = new OffscreenCanvas(width, height);
                    const context = canvas.getContext('2d');
                    if (!context) {
                        throw new Error('failed to create 2d context');
                    }
                    context.putImageData(imageData, 0, 0);
                    blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality ?? 0.9 });
                } else {
                    // fallback for browsers without OffscreenCanvas
                    const canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    const context = canvas.getContext('2d');
                    if (!context) {
                        throw new Error('failed to create 2d context');
                    }
                    context.putImageData(imageData, 0, 0);
                    blob = await new Promise<Blob>((resolve, reject) => {
                        canvas.toBlob(
                            (b) => (b ? resolve(b) : reject(new Error('failed to encode jpeg'))),
                            'image/jpeg',
                            quality ?? 0.9
                        );
                    });
                }
                bytes = new Uint8Array(await blob.arrayBuffer());
                extension = 'jpg';
                mimeType = 'image/jpeg';
            } else {
                // construct the webp codec
                if (!webpCodec) {
                    webpCodec = await WebPCodec.create();
                }

                bytes = webpCodec.encodeLosslessRGBA(data, width, height);
                extension = 'webp';
                mimeType = 'image/webp';
            }

            if (fileStream) {
                await fileStream.write(bytes);
                await fileStream.close();
            } else {
                downloadFile(bytes, `${baseFilename()}.${extension}`, mimeType);
            }

            return true;
        } catch (error) {
            // close the stream even on failure so the caller can remove the
            // empty file
            if (fileStream) {
                try {
                    await fileStream.close();
                } catch {
                    // stream already closed or errored
                }
            }

            await events.invoke('showPopup', {
                type: 'error',
                header: i18n.t('panel.render.failed'),
                message: `'${error.message ?? error}'`
            });

            return false;
        } finally {
            events.fire('stopSpinner');
        }
    });

    events.function('render.video', (videoSettings: VideoSettings, fileStream: FileSystemWritableFileStream) => {
        const renderImpl = async () => {
            events.fire('progressStart', i18n.t('panel.render.render-video'), true);

            // cancelling stops between frames, and between a frame's samples
            let cancelled = false;
            const cancelController = new AbortController();
            const cancelHandler = events.on('progressCancel', () => {
                cancelled = true;
                cancelController.abort();
            });

            let encoder: VideoEncoder | null = null;
            let referenceRenderer: ReferenceRenderer | null = null;
            let output: Output | null = null;
            let muxerWrites = Promise.resolve();

            // keep playback from swapping a sequence frame in between preparing and capturing one
            events.invoke('sequence.suspendPlayback');

            try {
                const {
                    startFrame,
                    endFrame,
                    frameRate,
                    width,
                    height,
                    transparentBg,
                    format,
                    codec: codecChoice,
                    projection,
                    levelHorizon
                } = videoSettings;

                const is360 = projection === 'equirect';

                // 360 mp4/mov exports have spherical metadata patched into the
                // finished buffer, so they render to memory with moov written
                // last (fastStart false) instead of streaming to disk
                const taggable = is360 && (format === 'mp4' || format === 'mov');

                const target = fileStream && !taggable ? new StreamTarget(fileStream) : new BufferTarget();

                // Configure output format and codec from lookup maps (default to mp4/h264)
                const formatConfig = FORMAT_CONFIG[format] ?? FORMAT_CONFIG.mp4;
                const outputFormat = formatConfig.create(taggable || !!fileStream);
                const fileExtension = formatConfig.extension;

                const encoderConfig = buildVideoEncoderConfig(videoSettings);
                const codecType = getVideoCodecType(codecChoice);

                output = new Output({
                    format: outputFormat,
                    target
                });

                const videoSource = new EncodedVideoPacketSource(codecType);
                output.addVideoTrack(videoSource, {
                    rotation: 0,
                    frameRate
                });

                await output.start();

                let encoderError: Error | null = null;
                let muxerError: Error | null = null;
                let muxerQueueSize = 0;

                // helper to create and configure a VideoEncoder instance
                const createEncoder = () => {
                    encoderError = null;
                    const enc = new VideoEncoder({
                        output: (chunk, meta) => {
                            const encodedPacket = EncodedPacket.fromEncodedChunk(chunk);
                            muxerQueueSize++;

                            // WebCodecs ignores a Promise returned by its output
                            // callback: awaiting the muxer here provides no
                            // backpressure, and a rejected write becomes an
                            // unhandled rejection that silently drops packets
                            // from the finished file. Chain the writes instead
                            // so failures surface via muxerError, muxerQueueSize
                            // drives backpressure in the encode loop, and every
                            // write has settled before output.finalize().
                            muxerWrites = muxerWrites
                                .then(async () => {
                                    if (!muxerError) {
                                        await videoSource.add(encodedPacket, meta);
                                    }
                                })
                                .catch((error) => {
                                    muxerError = error instanceof Error ? error : new Error(String(error));
                                })
                                .finally(() => {
                                    muxerQueueSize--;
                                });
                        },
                        error: (error) => {
                            encoderError = error;
                        }
                    });
                    enc.configure(encoderConfig);
                    return enc;
                };

                // fail fast on unsupported configurations (e.g. encoder
                // dimension limits) instead of erroring mid-render
                const support = await VideoEncoder.isConfigSupported(encoderConfig);
                if (!support.supported) {
                    throw new Error(`Unsupported video configuration (${codecChoice} @ ${width}x${height})`);
                }

                encoder = createEncoder();

                // the viewport doesn't redraw as the timeline moves the camera
                scene.lockedRenderMode = true;

                // cpu-side buffer to read pixels into
                const data = new Uint8Array(width * height * 4);

                // move to a frame: the timeline poses the camera and sequences load
                // their frame
                const prepareFrame = async (frameTime: number) => {
                    events.fire('timeline.time', frameTime);
                    await events.invoke('plysequence.setFrameAsync', Math.floor(frameTime));
                    // manually update the camera so position and rotation are correct
                    scene.camera.onUpdate(0);
                };

                // wrap and submit the pixels currently in the data buffer
                const encodeFrame = async (frameTime: number) => {
                    // construct the video frame
                    const videoFrame = new VideoFrame(data, {
                        format: 'RGBA',
                        codedWidth: width,
                        codedHeight: height,
                        timestamp: Math.floor(1e6 * frameTime),
                        duration: Math.floor(1e6 / frameRate)
                    });

                    // wait for encoder queue to drain if necessary (backpressure handling)
                    while (encoder.encodeQueueSize > MAX_QUEUE_SIZE) {
                        await new Promise<void>((resolve) => {
                            setTimeout(resolve, 1);
                        });
                    }
                    // muxerQueueSize is decremented by the write chain settling
                    // during the await

                    while (muxerQueueSize > MAX_QUEUE_SIZE) {
                        await muxerWrites;
                    }

                    // if the codec was reclaimed (e.g. browser backgrounded the tab),
                    // recreate the encoder and continue
                    let forceKeyFrame = false;
                    if (encoder.state === 'closed' && encoderError?.message?.includes('reclaimed')) {
                        encoder = createEncoder();
                        forceKeyFrame = true;
                    }

                    // check for non-recoverable encoder errors
                    if (encoderError || muxerError) {
                        videoFrame.close();
                        throw encoderError ?? muxerError;
                    }

                    encoder.encode(videoFrame, { keyFrame: forceKeyFrame });
                    videoFrame.close();
                };

                const animFrameRate = events.invoke('timeline.frameRate');
                const duration = (endFrame - startFrame) / animFrameRate;

                // each frame: the editor's gaussians read in place, the camera
                // sampled across the shutter for motion blur
                const backdrop = createBackdrop(
                    width,
                    height,
                    is360 ? 'equirect' : scene.camera.ortho ? 'ortho' : 'pinhole',
                    transparentBg
                );
                referenceRenderer = createReferenceRenderer(width, height, is360, transparentBg || !!backdrop);
                for (let frameTime = 0; frameTime <= duration; frameTime += 1.0 / frameRate) {
                    // check for cancellation
                    if (cancelled) break;

                    const center = startFrame + frameTime * animFrameRate;
                    await prepareFrame(center);
                    await referenceRenderer.sync();

                    // the lens's shutter spans that fraction of the frame interval, in animation frames
                    const lens = events.invoke('camera.lens') as LensSettings;
                    const shutterFrames = lens.motionBlur ? ((lens.shutterAngle / 360) * animFrameRate) / frameRate : 0;
                    const level = levelHorizon ?? true;
                    const { poseAt, motion } = shutterPoses(referenceRenderer, center, shutterFrames, level);
                    const sampling = lensSampling(lens.samples, referenceRenderer.projection, motion);
                    let frame;
                    try {
                        frame = await referenceRenderer.renderFrame(poseAt, sampling, {
                            signal: cancelController.signal
                        });
                    } catch (error) {
                        // a cancelled frame is dropped, not a failure
                        if (cancelled) break;
                        throw error;
                    }
                    data.set(frame.pixels);
                    backdrop?.over(data, poseAt(0.5), data);
                    await encodeFrame(frameTime);

                    events.fire('progressUpdate', {
                        text: i18n.t('panel.render.rendering', { ellipsis: true }),
                        progress: (100 * frameTime) / duration
                    });
                }

                // Flush and finalize output
                await encoder.flush();
                await muxerWrites;
                if (muxerError) {
                    throw muxerError;
                }
                await output.finalize();

                const filename = () => `${baseFilename()}.${fileExtension}`;

                if (taggable) {
                    // patch spherical metadata into the finished buffer so
                    // players auto-detect the equirectangular projection
                    if (!cancelled) {
                        let buffer = (target as BufferTarget).buffer;
                        try {
                            buffer = injectSphericalMetadata(buffer);
                        } catch (error) {
                            console.warn(`failed to inject spherical metadata: ${error.message ?? error}`);
                        }

                        if (fileStream) {
                            await fileStream.write(buffer);
                        } else {
                            downloadFile(buffer, filename());
                        }
                    }

                    // close the stream even when cancelled so the caller can
                    // remove the empty file
                    if (fileStream) {
                        await fileStream.close();
                    }
                } else if (!cancelled && !fileStream) {
                    // Download (skip if cancelled -- the caller will delete the file)
                    downloadFile((target as BufferTarget).buffer, filename());
                }

                return !cancelled;
            } catch (error) {
                // stop the encoder so no further packets are queued while
                // cleaning up
                if (encoder && encoder.state !== 'closed') {
                    encoder.close();
                }

                // the output's stream target holds a writer lock on the
                // destination file stream. drain in-flight muxer writes and
                // cancel the output to release it, otherwise the caller
                // cannot remove the partial file
                if (output) {
                    try {
                        await muxerWrites;
                        await output.cancel();
                    } catch {
                        // output already finalized or its target already closed
                    }
                }

                // tagged 360 exports write to the file stream directly, so
                // close it here too (mirrors render.image failure handling)
                if (fileStream) {
                    try {
                        await fileStream.close();
                    } catch {
                        // stream already closed or still locked by the output
                    }
                }

                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
                return false;
            } finally {
                if (encoder && encoder.state !== 'closed') {
                    encoder.close();
                }
                cancelHandler.off();

                referenceRenderer?.destroy();
                referenceRenderer = null;

                scene.lockedRenderMode = false;
                scene.forceRender = true; // camera likely moved, finish with normal render

                events.invoke('sequence.resumePlayback');
                events.fire('progressEnd');
            }
        };

        // Acquire a Web Lock during encoding to signal the browser that this tab is
        // actively working, which helps prevent aggressive background throttling and
        // codec reclamation.
        if (navigator.locks) {
            return navigator.locks.request('supersplat-video-render', renderImpl);
        }
        return renderImpl();
    });

    // the video's frames as numbered PNG files (name_0000.png, ...) written into
    // a folder, one frame encoded and written at a time. Returns false when
    // cancelled, declined or failed; frames already written stay on disk.
    events.function('render.sequence', async (videoSettings: VideoSettings, directory: FileSystemDirectoryHandle) => {
        const base = baseFilename();

        // An earlier sequence of the same name in the folder would be overwritten
        // frame by frame, and a longer one would leave its trailing frames mixed
        // in. Ask first, then remove all of its frames.
        const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const frameName = new RegExp(`^${escaped}_\\d{4,}\\.png$`);
        const existing: string[] = [];
        for await (const [name, handle] of directory.entries()) {
            if (handle.kind === 'file' && frameName.test(name)) {
                existing.push(name);
            }
        }
        if (existing.length > 0) {
            const result = await events.invoke('showPopup', {
                type: 'yesno',
                header: i18n.t('popup.render-video.replace-sequence'),
                message: i18n.t('popup.render-video.replace-sequence-message', {
                    number: existing.length,
                    name: `${base}_0000.png`
                })
            });
            if (result?.action !== 'yes') {
                return false;
            }
            for (const name of existing) {
                await directory.removeEntry(name);
            }
        }

        const renderImpl = async () => {
            events.fire('progressStart', i18n.t('panel.render.render-video'), true);

            let cancelled = false;
            const cancelController = new AbortController();
            const cancelHandler = events.on('progressCancel', () => {
                cancelled = true;
                cancelController.abort();
            });

            let referenceRenderer: ReferenceRenderer | null = null;

            // keep playback from swapping a sequence frame in between preparing and capturing one
            events.invoke('sequence.suspendPlayback');

            try {
                const { startFrame, endFrame, frameRate, width, height, transparentBg, projection, levelHorizon } =
                    videoSettings;

                const animFrameRate = events.invoke('timeline.frameRate');
                const duration = (endFrame - startFrame) / animFrameRate;
                const frameCount = Math.floor(duration * frameRate + 1e-6) + 1;
                const digits = Math.max(4, String(frameCount - 1).length);

                // the viewport doesn't redraw as the timeline moves the camera
                scene.lockedRenderMode = true;

                const is360 = projection === 'equirect';
                const backdrop = createBackdrop(
                    width,
                    height,
                    is360 ? 'equirect' : scene.camera.ortho ? 'ortho' : 'pinhole',
                    transparentBg
                );
                referenceRenderer = createReferenceRenderer(width, height, is360, transparentBg || !!backdrop);
                for (let index = 0; index < frameCount; index++) {
                    if (cancelled) break;

                    // move to the frame: the timeline poses the camera and sequences load their frame
                    const frameTime = index / frameRate;
                    const center = startFrame + frameTime * animFrameRate;
                    events.fire('timeline.time', center);
                    await events.invoke('plysequence.setFrameAsync', Math.floor(center));
                    scene.camera.onUpdate(0);
                    await referenceRenderer.sync();

                    // the lens's shutter spans that fraction of the frame interval, in animation frames
                    const lens = events.invoke('camera.lens') as LensSettings;
                    const shutterFrames = lens.motionBlur ? ((lens.shutterAngle / 360) * animFrameRate) / frameRate : 0;
                    const { poseAt, motion } = shutterPoses(
                        referenceRenderer,
                        center,
                        shutterFrames,
                        levelHorizon ?? true
                    );
                    const sampling = lensSampling(lens.samples, referenceRenderer.projection, motion);
                    let frame;
                    try {
                        frame = await referenceRenderer.renderFrame(poseAt, sampling, {
                            signal: cancelController.signal
                        });
                    } catch (error) {
                        // a cancelled frame is dropped, not a failure
                        if (cancelled) break;
                        throw error;
                    }

                    const pixels = backdrop?.over(frame.pixels, poseAt(0.5)) ?? frame.pixels;
                    const bytes = await encodePng(pixels, width, height);
                    const name = `${base}_${String(index).padStart(digits, '0')}.png`;
                    const file = await directory.getFileHandle(name, { create: true });
                    const writable = await file.createWritable();
                    try {
                        await writable.write(bytes);
                    } finally {
                        await writable.close();
                    }

                    events.fire('progressUpdate', {
                        text: i18n.t('panel.render.rendering', { ellipsis: true }),
                        progress: (100 * (index + 1)) / frameCount
                    });
                }

                return !cancelled;
            } catch (error) {
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
                return false;
            } finally {
                cancelHandler.off();

                referenceRenderer?.destroy();
                referenceRenderer = null;

                scene.lockedRenderMode = false;
                scene.forceRender = true; // camera likely moved, finish with normal render

                events.invoke('sequence.resumePlayback');
                events.fire('progressEnd');
            }
        };

        // as for video: keep the tab from being throttled while it renders
        if (navigator.locks) {
            return navigator.locks.request('supersplat-video-render', renderImpl);
        }
        return renderImpl();
    });
};

export { ImageSettings, registerRenderEvents };
export type { VideoSettings } from './video-config';
