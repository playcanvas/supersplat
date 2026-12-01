import { Container, Label } from '@playcanvas/pcui';

import type { Events } from '../events';
import type { LensSamples, LensSettings } from '../lens';

import { i18n } from './localization';
import closeSvg from './svg/close.svg';
import downloadSvg from './svg/download.svg';
import popOutSvg from './svg/pop-out.svg';
import refreshSvg from './svg/reset.svg';
import type { Tooltips } from './tooltips';

const createSvg = (svgString: string) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement;
};

type PreviewFrame = {
    pixels: Uint8Array;
    width: number;
    height: number;
    // progress frames: how far the render has come, in [0, 1]
    progress?: number;
};

// what the render's size follows: the window, the viewport, a preset or typed values
type SizeMode = 'window' | 'viewport' | 'HD' | 'QHD' | '4K' | 'custom';
const PRESET_SIZES: Record<string, [number, number]> = { HD: [1920, 1080], QHD: [2560, 1440], '4K': [3840, 2160] };
const MAX_SIZE = 16000;

// how long the view must stay unchanged before a render starts
const SETTLE_MS = 250;

// zoom limits, in image pixels per device pixel
const MAX_ZOOM = 16;

/**
 * The render preview (`renderWindow.visible`, opened from the Render menu): a
 * floating, resizable window showing the current view through the reference
 * renderer with the camera's lens, while the viewport stays live and editable
 * underneath. Once the view settles it renders at the chosen size - fitted to
 * the window, the viewport's, a preset (landscape or portrait) or typed -
 * showing the frame as it sharpens with a small progress bar. That size is
 * also the output size of the image and video exports (`render.outputSize`). Any change to what the viewport shows
 * (`scene.viewChanged`), to the lens or to the size aborts a render in flight
 * and renders again on the next settle; the last image stays up meanwhile.
 * The image zooms with the wheel (about the cursor), pans by dragging, and
 * downloads as a PNG at full size. The window is dragged by its header and
 * resized from its corner; the header's pop-out button moves the toolbar and
 * image into a popup browser window of their own (rendering still happens
 * here, only the pixels are drawn there), and closing that window docks them back.
 * The toolbar uses plain form controls so it works in either window.
 */
class RenderWindow extends Container {
    constructor(events: Events, tooltips: Tooltips) {
        super({ id: 'render-window', class: 'panel', hidden: true });

        // keep its pointer events from reaching the camera controls
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((eventName) => {
            this.dom.addEventListener(eventName, (event: Event) => event.stopPropagation());
        });

        // header

        const header = new Container({ class: 'panel-header' });
        const label = new Label({ class: 'panel-header-label' });
        i18n.bindText(label, 'panel.render-preview');
        const headerButton = (svg: string, labelKey: string) => {
            const button = new Container({ class: 'panel-header-button' });
            button.dom.appendChild(createSvg(svg));
            button.dom.setAttribute('role', 'button');
            button.dom.setAttribute('tabindex', '0');
            i18n.onChange(() => button.dom.setAttribute('aria-label', i18n.t(labelKey)), button);
            button.dom.addEventListener('keydown', (event: KeyboardEvent) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    button.dom.click();
                }
            });
            tooltips.register(button, () => i18n.t(labelKey), 'top');
            return button;
        };
        const popOutButton = headerButton(popOutSvg, 'panel.render-preview.pop-out');
        const closeButton = headerButton(closeSvg, 'panel.close');
        header.append(label);
        header.append(popOutButton);
        header.append(closeButton);
        this.append(header);

        // toolbar: size, the lens strip's toggle, zoom and download (plain
        // controls; see above)

        const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent: HTMLElement) => {
            const element = document.createElement(tag);
            element.className = className;
            parent.appendChild(element);
            return element;
        };

        // the toolbar and image move together between the panel and a popup
        // font-regular: the editor's font comes from its elements' class, not the page,
        // so the content carries it into a popup
        const content = el('div', 'render-window-content font-regular', this.dom);
        const toolbar = el('div', 'render-window-toolbar', content);

        const sizeSelect = el('select', 'render-window-select', toolbar);
        const widthInput = el('input', 'render-window-number', toolbar);
        el('span', 'render-window-times', toolbar).textContent = '×';
        const heightInput = el('input', 'render-window-number', toolbar);
        [widthInput, heightInput].forEach((input) => {
            input.type = 'number';
            input.min = '16';
            input.max = `${MAX_SIZE}`;
            input.step = '1';
        });
        // portrait: the presets with width and height swapped
        const portraitButton = el('button', 'render-window-button', toolbar);
        // only the presets have an orientation to flip (Fit Window is the default)
        portraitButton.disabled = true;
        const lensButton = el('button', 'render-window-button active', toolbar);
        // auto update (on: re-render as the view settles) or manual refresh
        const autoButton = el('button', 'render-window-button active', toolbar);
        const refreshButton = el('button', 'render-window-button render-window-icon-button', toolbar);
        refreshButton.appendChild(createSvg(refreshSvg));
        el('span', 'render-window-spacer', toolbar);
        const zoomLabel = el('span', 'render-window-zoom', toolbar);
        const fitButton = el('button', 'render-window-button', toolbar);
        const actualButton = el('button', 'render-window-button', toolbar);
        actualButton.textContent = '1:1';
        const downloadButton = el('button', 'render-window-button render-window-icon-button', toolbar);
        downloadButton.appendChild(createSvg(downloadSvg));

        const sizeModes: SizeMode[] = ['window', 'viewport', 'HD', 'QHD', '4K', 'custom'];
        i18n.onChange(() => {
            const labels: Record<SizeMode, string> = {
                window: i18n.t('panel.render-preview.size.window'),
                viewport: i18n.t('panel.render-preview.size.viewport'),
                HD: 'HD',
                QHD: 'QHD',
                '4K': '4K',
                custom: i18n.t('panel.render-preview.size.custom')
            };
            const value = sizeSelect.value || 'window';
            sizeSelect.replaceChildren(
                ...sizeModes.map((mode) => {
                    const option = document.createElement('option');
                    option.value = mode;
                    option.textContent = labels[mode];
                    return option;
                })
            );
            sizeSelect.value = value;
            sizeSelect.title = i18n.t('panel.render-preview.size');
            fitButton.textContent = i18n.t('panel.render-preview.zoom-fit');
            fitButton.title = i18n.t('panel.render-preview.zoom-fit.tooltip');
            actualButton.title = i18n.t('panel.render-preview.zoom-actual');
            downloadButton.title = i18n.t('panel.render-preview.download');
            portraitButton.textContent = i18n.t('panel.render-preview.portrait');
            portraitButton.title = i18n.t('panel.render-preview.portrait.tooltip');
            lensButton.textContent = i18n.t('panel.render-preview.camera');
            lensButton.title = i18n.t('panel.render-preview.camera.tooltip');
            autoButton.textContent = i18n.t('panel.render-preview.auto');
            autoButton.title = i18n.t('panel.render-preview.auto.tooltip');
            refreshButton.title = i18n.t('panel.render-preview.refresh');
        }, this);

        // the camera strip: the camera's settings - field of view, tone mapping
        // and anti-aliasing, which the viewport shows too (all three are also
        // in the Preferences panel), and the lens renders apply:
        // depth of field, motion blur and samples. Saved with the document;
        // the image and video exports apply them too. Shown until its toggle
        // hides it

        const lensStrip = el('div', 'render-window-lens', content);
        const lensField = <T extends HTMLElement>(control: T, labelKey: string, tooltipKey: string) => {
            const field = el('label', 'render-window-field', lensStrip);
            const text = el('span', 'render-window-field-label', field);
            field.appendChild(control);
            i18n.onChange(() => {
                text.textContent = i18n.t(labelKey);
                field.title = i18n.t(tooltipKey);
            }, this);
            return control;
        };
        const input = (className: string, type: string) => {
            const element = document.createElement('input');
            element.className = className;
            element.type = type;
            return element;
        };

        const fov = lensField(
            input('render-window-number', 'number'),
            'panel.settings.fov',
            'panel.settings.fov.tooltip'
        );
        Object.assign(fov, { min: '10', max: '120', step: '1' });
        const toneMapping = lensField(
            document.createElement('select'),
            'panel.settings.tone-mapping',
            'panel.settings.tone-mapping.tooltip'
        );
        toneMapping.className = 'render-window-select';
        const toneMappings = ['linear', 'neutral', 'aces', 'aces2', 'filmic', 'hejl'];
        const antiAlias = lensField(
            document.createElement('select'),
            'panel.settings.anti-alias',
            'panel.settings.anti-alias.tooltip'
        );
        antiAlias.className = 'render-window-select';
        const antiAliasModes = ['auto', 'on', 'off'];
        const dof = lensField(
            input('render-window-check', 'checkbox'),
            'panel.render-preview.depth-of-field',
            'panel.render-preview.depth-of-field.tooltip'
        );
        const aperture = lensField(
            input('render-window-number', 'number'),
            'panel.render-preview.aperture',
            'panel.render-preview.aperture.tooltip'
        );
        Object.assign(aperture, { min: '0.5', max: '64', step: '0.1' });
        const focus = lensField(
            input('render-window-number render-window-number-wide', 'number'),
            'panel.render-preview.focus-distance',
            'panel.render-preview.focus-distance.tooltip'
        );
        Object.assign(focus, { min: '0.001', step: '0.1' });
        const motionBlur = lensField(
            input('render-window-check', 'checkbox'),
            'panel.render-preview.motion-blur',
            'panel.render-preview.motion-blur.tooltip'
        );
        const shutter = lensField(
            input('render-window-number', 'number'),
            'panel.render-preview.shutter-angle',
            'panel.render-preview.shutter-angle.tooltip'
        );
        Object.assign(shutter, { min: '0', max: '360', step: '1' });
        const samples = lensField(
            document.createElement('select'),
            'panel.render-preview.samples',
            'panel.render-preview.samples.tooltip'
        );
        samples.className = 'render-window-select';

        const fixedSamples = [16, 32, 64, 128, 256];
        i18n.onChange(() => {
            focus.placeholder = i18n.t('panel.render-preview.focus-distance.target');
            const value = samples.value;
            samples.replaceChildren(
                ...[
                    ['draft', i18n.t('panel.render-preview.samples.draft')],
                    ['normal', i18n.t('panel.render-preview.samples.normal')],
                    ['high', i18n.t('panel.render-preview.samples.high')],
                    ...fixedSamples.map((n) => [`${n}`, i18n.t('panel.render-preview.samples.fixed', { count: n })])
                ].map(([v, t]) => {
                    const option = document.createElement('option');
                    option.value = v;
                    option.textContent = t;
                    return option;
                })
            );
            samples.value = value;
            const toneValue = toneMapping.value || 'linear';
            toneMapping.replaceChildren(
                ...toneMappings.map((mode) => {
                    const option = document.createElement('option');
                    option.value = mode;
                    option.textContent = i18n.t(`panel.settings.tone-mapping.${mode}`);
                    return option;
                })
            );
            toneMapping.value = toneValue;
            const antiAliasValue = antiAlias.value || 'on';
            antiAlias.replaceChildren(
                ...antiAliasModes.map((mode) => {
                    const option = document.createElement('option');
                    option.value = mode;
                    option.textContent = i18n.t(`panel.settings.anti-alias.${mode}`);
                    return option;
                })
            );
            antiAlias.value = antiAliasValue;
        }, this);

        // the field of view and tone mapping live on the camera
        const showFov = (value: number) => {
            fov.value = `${Math.round(value * 10) / 10}`;
        };
        events.on('camera.fov', showFov);
        events.on('camera.tonemapping', (value: string) => {
            toneMapping.value = value;
        });
        fov.addEventListener('change', () => {
            const value = Number(fov.value);
            if (Number.isFinite(value) && value >= 10 && value <= 120) {
                events.fire('camera.setFov', value);
            }
            showFov(events.invoke('camera.fov'));
        });
        toneMapping.addEventListener('change', () => events.fire('camera.setTonemapping', toneMapping.value));
        events.on('view.antiAlias', (value: string) => {
            antiAlias.value = value;
        });
        antiAlias.addEventListener('change', () => events.fire('view.setAntiAlias', antiAlias.value));

        const showLens = (lens: LensSettings) => {
            dof.checked = lens.depthOfField;
            aperture.value = `${lens.fStop}`;
            focus.value = lens.focusDistance === null ? '' : `${lens.focusDistance}`;
            motionBlur.checked = lens.motionBlur;
            shutter.value = `${lens.shutterAngle}`;
            samples.value = `${lens.samples}`;
        };
        events.on('camera.lens', showLens);
        showLens(events.invoke('camera.lens'));

        // a typed value that is not valid puts the field back
        const setLens = (value: Partial<LensSettings>) => {
            events.fire('camera.setLens', value);
            showLens(events.invoke('camera.lens'));
        };
        dof.addEventListener('change', () => setLens({ depthOfField: dof.checked }));
        aperture.addEventListener('change', () => setLens({ fStop: Number(aperture.value) }));
        focus.addEventListener('change', () => {
            const text = focus.value.trim();
            setLens({ focusDistance: text === '' ? null : Number(text) });
        });
        motionBlur.addEventListener('change', () => setLens({ motionBlur: motionBlur.checked }));
        shutter.addEventListener('change', () => setLens({ shutterAngle: Number(shutter.value) }));
        samples.addEventListener('change', () => {
            const value = samples.value;
            const adaptive = value === 'draft' || value === 'normal' || value === 'high';
            setLens({ samples: (adaptive ? value : Number(value)) as LensSamples });
        });

        lensButton.addEventListener('click', () => {
            const hidden = lensStrip.classList.toggle('collapsed');
            lensButton.classList.toggle('active', !hidden);
        });

        // the image

        const view = el('div', 'render-window-view', content);
        const image = el('canvas', 'render-window-image', view);
        // nothing to show until the first frame
        image.width = 0;
        image.height = 0;
        const bar = el('div', 'render-window-progress', view);
        const fill = el('div', 'render-window-progress-fill', bar);

        // drag the window by the header, kept inside the canvas container
        header.dom.addEventListener('pointerdown', (event: PointerEvent) => {
            const target = event.target as Node;
            if (event.button !== 0 || closeButton.dom.contains(target) || popOutButton.dom.contains(target)) return;
            const parent = this.dom.parentElement.getBoundingClientRect();
            const rect = this.dom.getBoundingClientRect();
            const dx = event.clientX - rect.left;
            const dy = event.clientY - rect.top;
            header.dom.setPointerCapture(event.pointerId);
            const move = (e: PointerEvent) => {
                const left = Math.min(Math.max(0, e.clientX - dx - parent.left), parent.width - rect.width);
                const top = Math.min(Math.max(0, e.clientY - dy - parent.top), parent.height - rect.height);
                this.dom.style.left = `${left}px`;
                this.dom.style.top = `${top}px`;
            };
            const up = () => {
                header.dom.removeEventListener('pointermove', move);
                header.dom.removeEventListener('pointerup', up);
                header.dom.removeEventListener('pointercancel', up);
            };
            header.dom.addEventListener('pointermove', move);
            header.dom.addEventListener('pointerup', up);
            header.dom.addEventListener('pointercancel', up);
        });

        // the bar's states: running at a fraction, complete (fades out), or reset
        const setProgress = (fraction: number) => {
            bar.classList.add('active');
            bar.classList.remove('done');
            fill.style.width = `${Math.max(2, fraction * 100)}%`;
        };
        const completeProgress = () => {
            fill.style.width = '100%';
            bar.classList.add('done');
        };
        const resetProgress = () => {
            bar.classList.remove('active', 'done');
            fill.style.width = '0%';
        };

        // the window showing the view: the editor's, or the popup's
        const viewWindow = () => view.ownerDocument.defaultView ?? window;

        // zoom and pan: zoom is image pixels per device pixel, null fits the
        // image to the view; the offset is the image's top-left in the view
        let zoom: number | null = null;
        let offsetX = 0;
        let offsetY = 0;

        const fitScale = () => Math.min(view.clientWidth / image.width, view.clientHeight / image.height);

        const layout = () => {
            if (!image.width || !image.height) return;
            const dpr = viewWindow().devicePixelRatio;
            const vw = view.clientWidth;
            const vh = view.clientHeight;
            // css pixels per image pixel
            const scale = zoom === null ? fitScale() : zoom / dpr;
            const w = image.width * scale;
            const h = image.height * scale;
            // centred when it fits, otherwise kept covering the view
            offsetX = w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, offsetX));
            offsetY = h <= vh ? (vh - h) / 2 : Math.min(0, Math.max(vh - h, offsetY));
            image.style.width = `${w}px`;
            image.style.height = `${h}px`;
            image.style.transform = `translate(${offsetX}px, ${offsetY}px)`;
            // magnified past device pixels: show the pixels, not a blur
            image.classList.toggle('pixelated', scale * dpr > 1.001);
            view.classList.toggle('pannable', w > vw || h > vh);
            zoomLabel.textContent = `${Math.round(scale * dpr * 100)}%`;
        };

        // zoom to z (null fits), keeping the view point (x, y) still
        const zoomTo = (z: number | null, x = view.clientWidth / 2, y = view.clientHeight / 2) => {
            if (!image.width) return;
            const dpr = viewWindow().devicePixelRatio;
            const from = zoom === null ? fitScale() : zoom / dpr;
            if (z !== null) {
                z = Math.min(MAX_ZOOM, Math.max(Math.min(fitScale() * dpr, 1), z));
                const to = z / dpr;
                offsetX = x - ((x - offsetX) / from) * to;
                offsetY = y - ((y - offsetY) / from) * to;
            }
            zoom = z;
            layout();
        };

        view.addEventListener(
            'wheel',
            (event: WheelEvent) => {
                event.preventDefault();
                const dpr = viewWindow().devicePixelRatio;
                const current = zoom ?? fitScale() * dpr;
                const rect = view.getBoundingClientRect();
                zoomTo(current * Math.exp(-event.deltaY * 0.002), event.clientX - rect.left, event.clientY - rect.top);
            },
            { passive: false }
        );

        view.addEventListener('pointerdown', (event: PointerEvent) => {
            if (event.button !== 0 || !view.classList.contains('pannable')) return;
            view.setPointerCapture(event.pointerId);
            view.classList.add('panning');
            let lastX = event.clientX;
            let lastY = event.clientY;
            const move = (e: PointerEvent) => {
                offsetX += e.clientX - lastX;
                offsetY += e.clientY - lastY;
                lastX = e.clientX;
                lastY = e.clientY;
                if (zoom === null) zoom = fitScale() * viewWindow().devicePixelRatio;
                layout();
            };
            const up = () => {
                view.classList.remove('panning');
                view.removeEventListener('pointermove', move);
                view.removeEventListener('pointerup', up);
                view.removeEventListener('pointercancel', up);
            };
            view.addEventListener('pointermove', move);
            view.addEventListener('pointerup', up);
            view.addEventListener('pointercancel', up);
        });

        // double-click: actual pixels at the cursor, or back to fit
        view.addEventListener('dblclick', (event: MouseEvent) => {
            const rect = view.getBoundingClientRect();
            zoomTo(zoom === null ? 1 : null, event.clientX - rect.left, event.clientY - rect.top);
        });

        fitButton.addEventListener('click', () => zoomTo(null));
        actualButton.addEventListener('click', () => zoomTo(1));

        // whether the preview is open, docked or popped out
        let open = false;
        let timer = 0;
        let controller: AbortController | null = null;
        // the last render, still unwinding after an abort: the next waits for it
        let inflight: Promise<void> = Promise.resolve();

        // the image shown, kept to redraw after the view moves between windows
        // and to download
        let shown: ImageData | null = null;
        const redraw = () => {
            if (!shown) return;
            if (image.width !== shown.width || image.height !== shown.height) {
                image.width = shown.width;
                image.height = shown.height;
                // a new size starts fitted
                zoom = null;
            }
            image.getContext('2d').putImageData(shown, 0, 0);
            layout();
        };

        // draw a frame, the finished one or the frame so far
        const show = (frame: PreviewFrame, done: boolean) => {
            shown = new ImageData(new Uint8ClampedArray(frame.pixels), frame.width, frame.height);
            downloadButton.disabled = false;
            redraw();
            if (done) {
                completeProgress();
            } else {
                setProgress(frame.progress ?? 0);
            }
        };

        downloadButton.disabled = true;
        downloadButton.addEventListener('click', () => {
            if (!shown) return;
            const canvas = document.createElement('canvas');
            canvas.width = shown.width;
            canvas.height = shown.height;
            canvas.getContext('2d').putImageData(shown, 0, 0);
            canvas.toBlob((blob) => {
                if (!blob) return;
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.download = `${events.invoke('render.baseFilename')}.png`;
                a.href = url;
                a.click();
                URL.revokeObjectURL(url);
            }, 'image/png');
        });

        let portrait = false;

        // the size the next render takes; `fitted` is false for the exports,
        // which render Fit Window at the viewport's size (the same framing)
        const renderSize = (fitted = true): [number, number] => {
            const mode = sizeSelect.value as SizeMode;
            // the viewport's size (a hidden canvas reports 0)
            const target = events.invoke('targetSize') as { width: number; height: number };
            const tw = Math.max(16, target.width);
            const th = Math.max(16, target.height);
            if (mode === 'window' && fitted) {
                // the viewport's aspect, fitted inside the view
                const dpr = viewWindow().devicePixelRatio;
                const scale = Math.min((view.clientWidth * dpr) / tw, (view.clientHeight * dpr) / th);
                return [Math.max(16, Math.round(tw * scale)), Math.max(16, Math.round(th * scale))];
            }
            if (mode === 'window' || mode === 'viewport') return [tw, th];
            if (mode === 'custom') {
                const read = (input: HTMLInputElement) =>
                    Math.min(MAX_SIZE, Math.max(16, Math.round(Number(input.value) || 16)));
                return [read(widthInput), read(heightInput)];
            }
            const [w, h] = PRESET_SIZES[mode];
            return portrait ? [h, w] : [w, h];
        };

        events.function('render.outputSize', () => {
            const [width, height] = renderSize(false);
            return { width, height };
        });

        // the size fields show the size in use; they are typed only in custom
        const syncSizeFields = () => {
            const custom = sizeSelect.value === 'custom';
            widthInput.disabled = !custom;
            heightInput.disabled = !custom;
            portraitButton.disabled = !(sizeSelect.value in PRESET_SIZES);
            if (!custom) {
                const [w, h] = renderSize();
                widthInput.value = `${w}`;
                heightInput.value = `${h}`;
            }
        };

        const render = async () => {
            timer = 0;
            const ctl = new AbortController();
            controller = ctl;
            resetProgress();
            setProgress(0);

            const previous = inflight;
            let done: () => void;
            inflight = new Promise<void>((resolve) => {
                done = resolve;
            });
            try {
                await previous;
                if (ctl.signal.aborted) return;
                syncSizeFields();
                const [width, height] = renderSize();
                const result = (await events.invoke(
                    'render.preview',
                    width,
                    height,
                    ctl.signal,
                    (frame: PreviewFrame) => {
                        if (!ctl.signal.aborted) show(frame, false);
                    }
                )) as PreviewFrame;
                if (ctl.signal.aborted) return;
                show(result, true);
            } catch (error) {
                if (ctl.signal.aborted || (error as Error).name === 'AbortError') return;
                setVisible(false);
                await events.invoke('showPopup', {
                    type: 'error',
                    header: i18n.t('panel.render.failed'),
                    message: `'${(error as Error).message ?? error}'`
                });
            } finally {
                if (controller === ctl) controller = null;
                done();
            }
        };

        // abort what is rendering and render again after `delay`
        const restart = (delay = SETTLE_MS) => {
            controller?.abort();
            controller = null;
            clearTimeout(timer);
            timer = 0;
            resetProgress();
            if (open) {
                timer = window.setTimeout(render, delay);
            }
        };

        // auto update re-renders once a change settles; manual waits for
        // Refresh, which lights up while the image is out of date
        let auto = true;
        const setStale = (stale: boolean) => refreshButton.classList.toggle('active', stale);
        const changed = () => {
            if (!open) return;
            if (auto) {
                restart();
            } else {
                setStale(true);
            }
        };
        const refresh = () => {
            setStale(false);
            restart(0);
        };
        autoButton.addEventListener('click', () => {
            auto = !auto;
            autoButton.classList.toggle('active', auto);
            if (auto && refreshButton.classList.contains('active')) refresh();
        });
        refreshButton.addEventListener('click', refresh);

        sizeSelect.addEventListener('change', () => {
            syncSizeFields();
            changed();
        });
        [widthInput, heightInput].forEach((input) => input.addEventListener('change', changed));
        portraitButton.addEventListener('click', () => {
            portrait = !portrait;
            portraitButton.classList.toggle('active', portrait);
            syncSizeFields();
            changed();
        });

        // the view's size sets the render's when it fits the window; otherwise
        // only the layout follows it
        let lastSize = '';
        const checkSize = () => {
            const size = `${view.clientWidth}x${view.clientHeight}`;
            if (size === lastSize) return;
            lastSize = size;
            layout();
            // closed, it waits for setVisible (the viewport's size may not exist yet)
            if (open && sizeSelect.value === 'window') {
                syncSizeFields();
                changed();
            }
        };
        new ResizeObserver(checkSize).observe(view);

        // popped out: the toolbar and image live in their own popup window
        // until it closes
        let popup: Window | null = null;

        const dock = () => {
            const win = popup;
            popup = null;
            this.dom.appendChild(content);
            redraw();
            this.hidden = !open;
            if (win && !win.closed) win.close();
            checkSize();
        };

        // a regular popup in every browser, not Chrome's Picture-in-Picture,
        // which always stays on top of the editor and other apps
        const popOut = () => {
            // open where the docked content is, at its size
            const rect = content.getBoundingClientRect();
            const width = Math.round(rect.width);
            const height = Math.round(rect.height);
            const chrome = window.outerHeight - window.innerHeight;
            const features = [
                'popup',
                `width=${width}`,
                `height=${height}`,
                `left=${Math.round(window.screenX + rect.left)}`,
                `top=${Math.round(window.screenY + chrome + rect.top)}`
            ].join(',');
            const win = window.open('', 'supersplat-render-preview', features);
            if (!win) return; // blocked: stay docked
            const doc = win.document;
            // the editor's stylesheet, which styles the content in either window
            doc.head.replaceChildren();
            doc.title = i18n.t('panel.render-preview');
            document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]').forEach((link) => {
                const copy = doc.createElement('link');
                copy.rel = 'stylesheet';
                copy.href = link.href;
                copy.addEventListener('load', checkSize);
                doc.head.appendChild(copy);
            });
            doc.body.className = 'render-window-popup';
            doc.body.replaceChildren(content);
            popup = win;
            this.hidden = true;
            redraw();
            win.addEventListener('resize', checkSize);
            win.addEventListener('pagehide', () => {
                if (popup === win) dock();
            });
            checkSize();
        };

        popOutButton.on('click', popOut);

        // a popped-out preview closes with the editor
        window.addEventListener('pagehide', () => popup?.close());

        const setVisible = (visible: boolean) => {
            if (visible === open) return;
            open = visible;
            if (popup) dock();
            this.hidden = !visible;
            if (visible) {
                // these don't all announce their starting values
                showFov(events.invoke('camera.fov'));
                toneMapping.value = events.invoke('camera.tonemapping');
                antiAlias.value = events.invoke('view.antiAlias');
            }
            syncSizeFields();
            // opening renders once, whatever the update mode
            setStale(false);
            restart();
            if (!visible) {
                // free the renderer's working buffers once the last render has unwound
                inflight.then(() => events.fire('render.releasePreview'));
            }
            events.fire('renderWindow.visible', visible);
        };

        closeButton.on('click', () => setVisible(false));

        events.function('renderWindow.visible', () => open);
        events.on('renderWindow.setVisible', setVisible);
        events.on('renderWindow.toggleVisible', () => setVisible(!open));
        ['scene.viewChanged', 'camera.lens', 'camera.tonemapping'].forEach((name) => events.on(name, changed));

        // resize from the corner handle (the CSS resize grip doesn't show in
        // every browser), kept inside the canvas container
        const resizeHandle = el('div', 'render-window-resize', this.dom);
        resizeHandle.addEventListener('pointerdown', (event: PointerEvent) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const parent = this.dom.parentElement.getBoundingClientRect();
            const rect = this.dom.getBoundingClientRect();
            const style = getComputedStyle(this.dom);
            const minWidth = parseFloat(style.minWidth) || 0;
            const minHeight = parseFloat(style.minHeight) || 0;
            const startX = event.clientX;
            const startY = event.clientY;
            resizeHandle.setPointerCapture(event.pointerId);
            const move = (e: PointerEvent) => {
                const width = Math.min(Math.max(minWidth, rect.width + e.clientX - startX), parent.right - rect.left);
                const height = Math.min(
                    Math.max(minHeight, rect.height + e.clientY - startY),
                    parent.bottom - rect.top
                );
                this.dom.style.width = `${width}px`;
                this.dom.style.height = `${height}px`;
            };
            const up = () => {
                resizeHandle.removeEventListener('pointermove', move);
                resizeHandle.removeEventListener('pointerup', up);
                resizeHandle.removeEventListener('pointercancel', up);
            };
            resizeHandle.addEventListener('pointermove', move);
            resizeHandle.addEventListener('pointerup', up);
            resizeHandle.addEventListener('pointercancel', up);
        });
    }
}

export { RenderWindow };
