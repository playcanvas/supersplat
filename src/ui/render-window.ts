import { Container } from '@playcanvas/pcui';

import type { Events } from '../events';
import type { LensSamples, LensSettings } from '../lens';

import { i18n } from './localization';
import cameraSvg from './svg/camera-panel.svg';
import closeSvg from './svg/close.svg';
import dockSvg from './svg/dock.svg';
import downloadSvg from './svg/download.svg';
import popOutSvg from './svg/pop-out.svg';
import renderSvg from './svg/render.svg';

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

// the aperture control's steps: a camera's third stops from f/0.7 to f/64
const F_STOPS = [
    0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.4, 1.6, 1.8, 2, 2.2, 2.5, 2.8, 3.2, 3.5, 4, 4.5, 5, 5.6, 6.3, 7.1, 8, 9, 10, 11, 13,
    14, 16, 18, 20, 22, 25, 29, 32, 36, 40, 45, 51, 57, 64
];

// how long the view must stay unchanged before a render starts
const SETTLE_MS = 250;

// zoom limits, in image pixels per device pixel
const MAX_ZOOM = 16;

/**
 * The render window (`renderWindow.visible`, opened from the Render menu): a
 * floating, resizable window showing the current view through the reference
 * renderer with the camera's lens, while the viewport stays live and editable
 * underneath. A bar along the top (the title, render and auto update, pop
 * out or dock, close) sits over the image, with a small toolbar floating on
 * it (size, zoom, download), and a sidebar of the render settings (output
 * size, camera, depth of field, motion blur, sampling). Once the view settles it renders at the
 * chosen size - filling the window, the viewport's, a preset (landscape or
 * portrait) or typed - showing the frame as it sharpens with a small progress
 * bar. That size is also the output size of the image and video exports
 * (`render.outputSize`). Any change to what the viewport shows
 * (`scene.viewChanged`), to the lens or to the size aborts a render in flight
 * and renders again on the next settle; the last image stays up meanwhile.
 * The image zooms with the wheel (about the cursor), pans by dragging, and
 * downloads as a PNG at full size. The window is dragged by its bar and
 * resized from its corner. The content can instead live in a popup browser
 * window of its own (rendering still happens here, only the pixels are drawn
 * there); see `renderWindow.windowed` below. The content uses plain form
 * controls so it works in either window.
 */
class RenderWindow extends Container {
    constructor(events: Events) {
        super({ id: 'render-window', class: 'panel', hidden: true });

        // keep its pointer events from reaching the camera controls
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((eventName) => {
            this.dom.addEventListener(eventName, (event: Event) => event.stopPropagation());
        });

        // the content - the bar, image and settings sidebar - moves between
        // the panel and a popup, so it is built from plain controls, styled
        // like the editor's (pcui's widgets misbehave in another document)

        const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent: HTMLElement) => {
            const element = document.createElement(tag);
            element.className = className;
            parent.appendChild(element);
            return element;
        };
        const input = (className: string, type: string, parent: HTMLElement) => {
            const element = el('input', className, parent);
            element.type = type;
            return element;
        };
        const options = (select: HTMLSelectElement, entries: [string, string][]) => {
            const value = select.value;
            select.replaceChildren(
                ...entries.map(([v, t]) => {
                    const option = document.createElement('option');
                    option.value = v;
                    option.textContent = t;
                    return option;
                })
            );
            if (value) select.value = value;
        };

        // font-regular: the editor's font comes from its elements' class, not
        // the page, so the content carries it into a popup
        const content = el('div', 'render-window-content font-regular', this.dom);
        // the bar: the window's header, docked or popped out
        const bar = el('div', 'render-window-bar', content);
        const body = el('div', 'render-window-body', content);

        // the image, with a small progress bar over it
        const view = el('div', 'render-window-view', body);
        const image = el('canvas', 'render-window-image', view);
        // nothing to show until the first frame
        image.width = 0;
        image.height = 0;
        const progressBar = el('div', 'render-window-progress', view);
        const fill = el('div', 'render-window-progress-fill', progressBar);

        // the settings sidebar: sections of label + control rows, like the
        // editor's panels. The camera's settings are saved with the document
        // and the image and video exports use them too
        const sidebar = el('div', 'render-window-sidebar', body);

        // a section; `toggleTooltipKey` puts an on/off switch in its header,
        // which then toggles it from anywhere along the bar
        const section = (labelKey: string, toggleTooltipKey?: string) => {
            const root = el('div', 'render-window-section', sidebar);
            const header = el(toggleTooltipKey ? 'label' : 'div', 'render-window-section-header', root);
            const title = el('span', 'render-window-section-label', header);
            const toggle = toggleTooltipKey ? input('render-window-switch', 'checkbox', header) : null;
            const rows = el('div', 'render-window-section-rows', root);
            i18n.onChange(() => {
                title.textContent = i18n.t(labelKey);
                if (toggle) header.title = i18n.t(toggleTooltipKey);
            }, this);
            return { rows, toggle };
        };

        // a label + control row; the label carries the tooltip
        const row = <T extends HTMLElement>(rows: HTMLElement, labelKey: string, tooltipKey: string, control: T) => {
            const line = el('label', 'render-window-row', rows);
            const text = el('span', 'render-window-row-label', line);
            line.appendChild(control);
            i18n.onChange(() => {
                text.textContent = i18n.t(labelKey);
                line.title = i18n.t(tooltipKey);
            }, this);
            return control;
        };
        const select = () => {
            const element = document.createElement('select');
            element.className = 'render-window-select';
            return element;
        };
        const number = (min: string, max: string, step: string) => {
            const element = document.createElement('input');
            element.className = 'render-window-number';
            element.type = 'number';
            Object.assign(element, { min, max, step });
            return element;
        };
        // the aperture, shown as f/N: like a camera's aperture ring, dragging
        // sideways, the wheel or the arrow keys step through the third stops,
        // and clicking without dragging types any f-number
        const fStop = (onChange: (value: number) => void) => {
            const element = document.createElement('input');
            element.className = 'render-window-number render-window-stop';
            element.type = 'text';
            element.inputMode = 'decimal';
            let value = 2.8;
            const show = () => {
                element.value = `f/${value}`;
            };
            const set = (next: number) => {
                if (!Number.isFinite(next) || next <= 0 || next === value) {
                    show();
                    return;
                }
                value = next;
                show();
                onChange(value);
            };
            // the next stop above (dir 1) or below (-1), from a typed value too
            const step = (dir: number) => {
                const next =
                    dir > 0
                        ? F_STOPS.find((stop) => stop > value + 1e-6)
                        : [...F_STOPS].reverse().find((stop) => stop < value - 1e-6);
                if (next !== undefined) set(next);
            };
            element.addEventListener('change', () => set(Number(element.value.replace(/^\s*f\s*\/\s*/i, ''))));
            element.addEventListener('blur', show);
            element.addEventListener('keydown', (event: KeyboardEvent) => {
                if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                    event.preventDefault();
                    step(event.key === 'ArrowUp' ? 1 : -1);
                    element.select();
                } else if (event.key === 'Enter') {
                    element.blur();
                }
            });
            element.addEventListener(
                'wheel',
                (event: WheelEvent) => {
                    event.preventDefault();
                    if (event.deltaY !== 0) step(event.deltaY < 0 ? 1 : -1);
                },
                { passive: false }
            );
            // a drag of DRAG_STEP pixels moves one stop; a click edits
            const DRAG_STEP = 8;
            element.addEventListener('pointerdown', (event: PointerEvent) => {
                if (event.button !== 0 || element.ownerDocument.activeElement === element) return;
                event.preventDefault();
                element.setPointerCapture(event.pointerId);
                const startX = event.clientX;
                let moved = 0;
                let dragging = false;
                const move = (e: PointerEvent) => {
                    const stops = Math.trunc((e.clientX - startX) / DRAG_STEP);
                    if (stops !== 0) dragging = true;
                    while (moved < stops) {
                        step(1);
                        moved++;
                    }
                    while (moved > stops) {
                        step(-1);
                        moved--;
                    }
                };
                const up = () => {
                    element.removeEventListener('pointermove', move);
                    element.removeEventListener('pointerup', up);
                    element.removeEventListener('pointercancel', up);
                    if (!dragging) {
                        element.focus();
                        element.select();
                    }
                };
                element.addEventListener('pointermove', move);
                element.addEventListener('pointerup', up);
                element.addEventListener('pointercancel', up);
            });
            show();
            return {
                element,
                setValue: (next: number) => {
                    value = next;
                    if (element.ownerDocument.activeElement !== element) show();
                }
            };
        };
        // a slider with its value field, like pcui's
        const slider = (min: number, max: number, onChange: (value: number) => void) => {
            const element = document.createElement('div');
            element.className = 'render-window-slider';
            const field = input('render-window-number', 'number', element);
            const range = input('render-window-range', 'range', element);
            for (const control of [field, range]) Object.assign(control, { min: `${min}`, max: `${max}`, step: '1' });
            const setValue = (value: number) => {
                field.value = `${value}`;
                range.value = `${value}`;
            };
            range.addEventListener('input', () => {
                field.value = range.value;
            });
            range.addEventListener('change', () => onChange(Number(range.value)));
            field.addEventListener('change', () => onChange(Number(field.value)));
            return { element, setValue };
        };
        const toggleSwitch = () => {
            const element = document.createElement('input');
            element.className = 'render-window-switch';
            element.type = 'checkbox';
            return element;
        };

        // output: the render's size, which the exports use too
        const output = section('panel.render-preview.section-output');
        const sizeSelect = row(output.rows, 'panel.render-preview.size', 'panel.render-preview.size.tooltip', select());
        const sizeFields = document.createElement('div');
        sizeFields.className = 'render-window-size';
        const widthInput = input('render-window-number', 'number', sizeFields);
        el('span', 'render-window-times', sizeFields).textContent = '×';
        const heightInput = input('render-window-number', 'number', sizeFields);
        [widthInput, heightInput].forEach((field) =>
            Object.assign(field, { min: '16', max: `${MAX_SIZE}`, step: '1' })
        );
        row(output.rows, 'panel.render-preview.resolution', 'panel.render-preview.size.tooltip', sizeFields);
        // portrait: the presets with width and height swapped; only the
        // presets have an orientation to flip (Fit Window is the default)
        const portraitSwitch = row(
            output.rows,
            'panel.render-preview.portrait',
            'panel.render-preview.portrait.tooltip',
            toggleSwitch()
        );
        portraitSwitch.disabled = true;

        // background: a 360 (equirectangular) image behind the splats in the
        // preview and the image and video exports, and its turn about the
        // vertical axis. The file input travels with the content, so the
        // picker opens from whichever window the content is in
        const background = section('panel.render-preview.section-background');
        const backgroundFile = document.createElement('div');
        backgroundFile.className = 'render-window-file';
        const backgroundInput = input('', 'file', backgroundFile);
        backgroundInput.accept = 'image/*';
        backgroundInput.hidden = true;
        const backgroundChoose = el('button', 'render-window-file-name', backgroundFile);
        backgroundChoose.type = 'button';
        const backgroundClear = el('button', 'render-window-file-clear', backgroundFile);
        backgroundClear.type = 'button';
        backgroundClear.appendChild(createSvg(closeSvg));
        row(
            background.rows,
            'panel.render-preview.background-image',
            'panel.render-preview.background-image.tooltip',
            backgroundFile
        );
        const backgroundRotation = slider(0, 360, (value) => {
            const degrees = Number.isFinite(value) ? Math.min(360, Math.max(0, value)) : 0;
            // a typed value out of range shows as it was taken
            backgroundRotation.setValue(degrees);
            events.fire('render.setBackgroundRotation', degrees);
        });
        row(
            background.rows,
            'panel.render-preview.background-rotation',
            'panel.render-preview.background-rotation.tooltip',
            backgroundRotation.element
        );
        // the image's file name, as the render reports it (none to start with)
        let backgroundName: string | null = null;
        const showBackground = () => {
            const name = backgroundName;
            backgroundChoose.textContent = name ?? i18n.t('panel.render-preview.background-image.choose');
            backgroundChoose.classList.toggle('set', !!name);
            backgroundClear.hidden = !name;
            backgroundClear.title = i18n.t('panel.render-preview.background-image.clear');
        };
        i18n.onChange(showBackground, this);
        events.on('render.backgroundImage', (name: string | null) => {
            backgroundName = name;
            showBackground();
        });
        backgroundRotation.setValue(0);
        events.on('render.backgroundRotation', (degrees: number) => backgroundRotation.setValue(degrees));
        // the row is a label: keep a click from reaching the file input twice
        backgroundChoose.addEventListener('click', (event: MouseEvent) => {
            event.preventDefault();
            backgroundInput.click();
        });
        backgroundInput.addEventListener('click', (event: MouseEvent) => event.stopPropagation());
        backgroundInput.addEventListener('change', async () => {
            const file = backgroundInput.files?.[0];
            // choosing the same file again still reports a change
            backgroundInput.value = '';
            if (file) await events.invoke('render.setBackgroundImage', file);
        });
        backgroundClear.addEventListener('click', (event: MouseEvent) => {
            event.preventDefault();
            events.invoke('render.setBackgroundImage', null);
        });

        // camera: field of view, tone mapping and anti-aliasing, which the
        // viewport shows too (and the Preferences panel duplicates)
        const camera = section('panel.settings.section-camera');
        const fov = row(camera.rows, 'panel.settings.fov', 'panel.settings.fov.tooltip', number('10', '120', '1'));
        const toneMapping = row(
            camera.rows,
            'panel.settings.tone-mapping',
            'panel.settings.tone-mapping.tooltip',
            select()
        );
        const toneMappings = ['linear', 'neutral', 'aces', 'aces2', 'filmic', 'hejl'];
        const antiAlias = row(camera.rows, 'panel.settings.anti-alias', 'panel.settings.anti-alias.tooltip', select());
        const antiAliasModes = ['auto', 'on', 'off'];

        // depth of field and motion blur: switched in their headers, their
        // settings editable either way
        const depthOfField = section(
            'panel.render-preview.depth-of-field',
            'panel.render-preview.depth-of-field.tooltip'
        );
        const dof = depthOfField.toggle!;
        const aperture = fStop((value) => setLens({ fStop: value }));
        row(
            depthOfField.rows,
            'panel.render-preview.aperture',
            'panel.render-preview.aperture.tooltip',
            aperture.element
        );
        const focus = row(
            depthOfField.rows,
            'panel.render-preview.focus-distance',
            'panel.render-preview.focus-distance.tooltip',
            number('0.001', '', '0.1')
        );
        const motion = section('panel.render-preview.motion-blur', 'panel.render-preview.motion-blur.tooltip');
        const motionBlur = motion.toggle!;
        const shutter = slider(0, 360, (value) => setLens({ shutterAngle: value }));
        row(
            motion.rows,
            'panel.render-preview.shutter-angle',
            'panel.render-preview.shutter-angle.tooltip',
            shutter.element
        );

        const sampling = section('panel.render-preview.section-sampling');
        const samples = row(
            sampling.rows,
            'panel.render-preview.samples',
            'panel.render-preview.samples.tooltip',
            select()
        );
        const fixedSamples = [16, 32, 64, 128, 256];

        // the bar: the title, render and auto update; then pop out or dock,
        // and close
        const button = (parent: HTMLElement, className: string, svg?: string) => {
            const element = el('button', `render-window-button ${className}`, parent);
            if (svg) element.appendChild(createSvg(svg));
            return element;
        };
        el('span', 'render-window-bar-icon', bar).appendChild(createSvg(cameraSvg));
        const title = el('span', 'render-window-bar-title', bar);
        // render now: with auto update off, lit while the image is out of date
        const renderButton = button(bar, 'render-window-icon-button', renderSvg);
        // auto update (on: re-render as the view settles) or manual render
        const autoField = el('label', 'render-window-auto', bar);
        const autoSwitch = input('render-window-switch', 'checkbox', autoField);
        autoSwitch.checked = true;
        const autoText = el('span', '', autoField);
        el('span', 'render-window-spacer', bar);
        // windowed or embedded, in one place: pop out while docked, dock while popped out
        const popOutButton = button(bar, 'render-window-icon-button', popOutSvg);
        const dockButton = button(bar, 'render-window-icon-button', dockSvg);
        dockButton.hidden = true;
        // docked only: a popup closes with its window
        const closeButton = button(bar, 'render-window-icon-button', closeSvg);

        // the image's toolbar, floating at its bottom left: what the image
        // is, its zoom and download. Its pointer and wheel events stay off the
        // image's pan and zoom
        const imageTools = el('div', 'render-window-image-tools', view);
        // nothing to describe until the first frame
        imageTools.hidden = true;
        ['pointerdown', 'wheel', 'dblclick'].forEach((eventName) => {
            imageTools.addEventListener(eventName, (event: Event) => event.stopPropagation());
        });
        const info = el('span', 'render-window-info', imageTools);
        el('span', 'render-window-separator', imageTools);
        const zoomLabel = el('span', 'render-window-zoom', imageTools);
        const fitButton = button(imageTools, '');
        const actualButton = button(imageTools, '');
        actualButton.textContent = '1:1';
        el('span', 'render-window-separator', imageTools);
        const downloadButton = button(imageTools, 'render-window-icon-button', downloadSvg);

        const sizeModes: SizeMode[] = ['window', 'viewport', 'HD', 'QHD', '4K', 'custom'];
        i18n.onChange(() => {
            const sizeLabels: Record<SizeMode, string> = {
                window: i18n.t('panel.render-preview.size.window'),
                viewport: i18n.t('panel.render-preview.size.viewport'),
                HD: 'HD',
                QHD: 'QHD',
                '4K': '4K',
                custom: i18n.t('panel.render-preview.size.custom')
            };
            options(
                sizeSelect,
                sizeModes.map((mode) => [mode, sizeLabels[mode]])
            );
            if (!sizeSelect.value) sizeSelect.value = 'window';
            options(
                toneMapping,
                toneMappings.map((mode) => [mode, i18n.t(`panel.settings.tone-mapping.${mode}`)])
            );
            options(
                antiAlias,
                antiAliasModes.map((mode) => [mode, i18n.t(`panel.settings.anti-alias.${mode}`)])
            );
            options(samples, [
                ['draft', i18n.t('panel.render-preview.samples.draft')],
                ['normal', i18n.t('panel.render-preview.samples.normal')],
                ['high', i18n.t('panel.render-preview.samples.high')],
                ...fixedSamples.map(
                    (n) => [`${n}`, i18n.t('panel.render-preview.samples.fixed', { count: n })] as [string, string]
                )
            ]);
            focus.placeholder = i18n.t('panel.render-preview.focus-distance.target');
            title.textContent = i18n.t('panel.render-preview');
            renderButton.title = i18n.t('panel.render-preview.refresh');
            closeButton.title = i18n.t('panel.close');
            autoText.textContent = i18n.t('panel.render-preview.auto');
            autoField.title = i18n.t('panel.render-preview.auto.tooltip');
            fitButton.textContent = i18n.t('panel.render-preview.zoom-fit');
            fitButton.title = i18n.t('panel.render-preview.zoom-fit.tooltip');
            actualButton.title = i18n.t('panel.render-preview.zoom-actual');
            downloadButton.title = i18n.t('panel.render-preview.download');
            popOutButton.title = i18n.t('panel.render-preview.pop-out');
            dockButton.title = i18n.t('panel.render-preview.dock');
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
            aperture.setValue(lens.fStop);
            focus.value = lens.focusDistance === null ? '' : `${lens.focusDistance}`;
            motionBlur.checked = lens.motionBlur;
            shutter.setValue(lens.shutterAngle);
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
        focus.addEventListener('change', () => {
            const text = focus.value.trim();
            setLens({ focusDistance: text === '' ? null : Number(text) });
        });
        motionBlur.addEventListener('change', () => setLens({ motionBlur: motionBlur.checked }));
        samples.addEventListener('change', () => {
            const value = samples.value;
            const adaptive = value === 'draft' || value === 'normal' || value === 'high';
            setLens({ samples: (adaptive ? value : Number(value)) as LensSamples });
        });

        // drag the docked window by its bar (not its controls), kept inside
        // the canvas container
        bar.addEventListener('pointerdown', (event: PointerEvent) => {
            const target = event.target as Element;
            if (event.button !== 0 || popup || target.closest('button, input, label')) return;
            const parent = this.dom.parentElement.getBoundingClientRect();
            const rect = this.dom.getBoundingClientRect();
            const dx = event.clientX - rect.left;
            const dy = event.clientY - rect.top;
            bar.setPointerCapture(event.pointerId);
            const move = (e: PointerEvent) => {
                const left = Math.min(Math.max(0, e.clientX - dx - parent.left), parent.width - rect.width);
                const top = Math.min(Math.max(0, e.clientY - dy - parent.top), parent.height - rect.height);
                this.dom.style.left = `${left}px`;
                this.dom.style.top = `${top}px`;
            };
            const up = () => {
                bar.removeEventListener('pointermove', move);
                bar.removeEventListener('pointerup', up);
                bar.removeEventListener('pointercancel', up);
            };
            bar.addEventListener('pointermove', move);
            bar.addEventListener('pointerup', up);
            bar.addEventListener('pointercancel', up);
        });

        // the progress bar's states: running at a fraction, complete (fades out), or reset
        const setProgress = (fraction: number) => {
            progressBar.classList.add('active');
            progressBar.classList.remove('done');
            fill.style.width = `${Math.max(2, fraction * 100)}%`;
        };
        const completeProgress = () => {
            fill.style.width = '100%';
            progressBar.classList.add('done');
        };
        const resetProgress = () => {
            progressBar.classList.remove('active', 'done');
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
            imageTools.hidden = false;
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

        // the window's size in device pixels, kept for the exports while the
        // preview is closed (whose view then has no size)
        let windowSize: [number, number] | null = null;

        // the size the next render takes, which the exports use too. Fit Window
        // fills the window, so resizing it frames the shot
        const renderSize = (): [number, number] => {
            const mode = sizeSelect.value as SizeMode;
            if (mode === 'window' && view.clientWidth && view.clientHeight) {
                const dpr = viewWindow().devicePixelRatio;
                windowSize = [
                    Math.max(16, Math.round(view.clientWidth * dpr)),
                    Math.max(16, Math.round(view.clientHeight * dpr))
                ];
            }
            if (mode === 'window' && windowSize) return windowSize;
            if (mode === 'window' || mode === 'viewport') {
                // the viewport's size (a hidden canvas reports 0); Fit Window
                // before the preview has ever been open too
                const target = events.invoke('targetSize') as { width: number; height: number };
                return [Math.max(16, target.width), Math.max(16, target.height)];
            }
            if (mode === 'custom') {
                const read = (input: HTMLInputElement) =>
                    Math.min(MAX_SIZE, Math.max(16, Math.round(Number(input.value) || 16)));
                return [read(widthInput), read(heightInput)];
            }
            const [w, h] = PRESET_SIZES[mode];
            return portrait ? [h, w] : [w, h];
        };

        events.function('render.outputSize', () => {
            const [width, height] = renderSize();
            return { width, height };
        });

        // the size fields show the size in use; they are typed only in custom
        const syncSizeFields = () => {
            const custom = sizeSelect.value === 'custom';
            widthInput.disabled = !custom;
            heightInput.disabled = !custom;
            portraitSwitch.disabled = !(sizeSelect.value in PRESET_SIZES);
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
                info.textContent = `${width} × ${height}`;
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

        // abort what is rendering or about to
        const cancel = () => {
            controller?.abort();
            controller = null;
            clearTimeout(timer);
            timer = 0;
            resetProgress();
        };

        // abort what is rendering and render again after `delay`
        const restart = (delay = SETTLE_MS) => {
            cancel();
            if (open) {
                timer = window.setTimeout(render, delay);
            }
        };

        // auto update re-renders once a change settles (the render button is
        // then disabled); manual waits for the render button, which lights up
        // while the image is out of date. Either way a change aborts the render
        // in flight, which reads the editor's live buffers
        let auto = true;
        const setStale = (stale: boolean) => renderButton.classList.toggle('active', stale);
        const changed = () => {
            if (!open) return;
            if (auto) {
                restart();
            } else {
                cancel();
                setStale(true);
            }
        };
        const renderNow = () => {
            setStale(false);
            restart(0);
        };
        renderButton.disabled = true;
        autoSwitch.addEventListener('change', () => {
            auto = autoSwitch.checked;
            renderButton.disabled = auto;
            if (auto && renderButton.classList.contains('active')) renderNow();
        });
        renderButton.addEventListener('click', renderNow);

        sizeSelect.addEventListener('change', () => {
            syncSizeFields();
            changed();
        });
        [widthInput, heightInput].forEach((input) => input.addEventListener('change', changed));
        portraitSwitch.addEventListener('change', () => {
            portrait = portraitSwitch.checked;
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

        // popped out: the content lives in its own popup window. Windowed or
        // embedded is a stored preference (`renderWindow.windowed`, windowed by
        // default): opening the preview opens it that way, the bar's
        // pop-out / dock button switches it, and closing the popup closes the
        // preview
        let popup: Window | null = null;
        let windowed = true;
        // where the popup was last, for the next one this session
        let popupRect: { left: number; top: number; width: number; height: number } | null = null;

        const setWindowed = (value: boolean) => {
            if (value === windowed) return;
            windowed = value;
            events.fire('renderWindow.windowed', value);
        };

        const dock = () => {
            const win = popup;
            popup = null;
            if (win && !win.closed) {
                popupRect = { left: win.screenX, top: win.screenY, width: win.innerWidth, height: win.innerHeight };
            }
            popOutButton.hidden = false;
            dockButton.hidden = true;
            closeButton.hidden = false;
            this.dom.appendChild(content);
            redraw();
            this.hidden = !open;
            if (win && !win.closed) win.close();
            checkSize();
        };

        // a regular popup in every browser, not Chrome's Picture-in-Picture,
        // which always stays on top of the editor and other apps. Opens where it
        // was last, else over the docked content at its size, else centred over
        // the editor. Returns false when the browser blocks it
        const popOut = () => {
            let { left, top, width, height } = popupRect ?? { left: 0, top: 0, width: 0, height: 0 };
            if (!popupRect) {
                const rect = content.getBoundingClientRect();
                const chrome = window.outerHeight - window.innerHeight;
                width = Math.round(rect.width) || 760;
                height = Math.round(rect.height) || 488;
                left = rect.width ? window.screenX + rect.left : window.screenX + (window.outerWidth - width) / 2;
                top = rect.width
                    ? window.screenY + chrome + rect.top
                    : window.screenY + (window.outerHeight - height) / 2;
            }
            const features = [
                'popup',
                `width=${width}`,
                `height=${height}`,
                `left=${Math.round(left)}`,
                `top=${Math.round(top)}`
            ].join(',');
            const win = window.open('', 'supersplat-render-preview', features);
            if (!win) return false;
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
            popOutButton.hidden = true;
            dockButton.hidden = false;
            closeButton.hidden = true;
            this.hidden = true;
            redraw();
            win.addEventListener('resize', checkSize);
            win.addEventListener('pagehide', () => {
                if (popup !== win) return;
                popupRect = { left: win.screenX, top: win.screenY, width: win.innerWidth, height: win.innerHeight };
                setVisible(false);
            });
            checkSize();
            return true;
        };

        // switching only remembers the mode once it took (a blocked popup stays docked)
        popOutButton.addEventListener('click', () => {
            if (popOut()) setWindowed(true);
        });
        dockButton.addEventListener('click', () => {
            setWindowed(false);
            dock();
        });
        events.on('renderWindow.setWindowed', (value: boolean) => {
            setWindowed(value);
            if (!open) return;
            if (value && !popup) popOut();
            else if (!value && popup) dock();
        });

        // a popped-out preview closes with the editor
        window.addEventListener('pagehide', () => popup?.close());

        const setVisible = (visible: boolean) => {
            if (visible === open) {
                // already open: bring the popup to the front
                if (visible) popup?.focus();
                return;
            }
            open = visible;
            if (popup) dock();
            this.hidden = !visible;
            // windowed: the popup takes the content (docked if it is blocked)
            if (visible && windowed) popOut();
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

        closeButton.addEventListener('click', () => setVisible(false));

        events.function('renderWindow.visible', () => open);
        events.on('renderWindow.setVisible', setVisible);
        events.on('renderWindow.toggleVisible', () => setVisible(!open));
        // the background colour reaches the render but not the viewport's change tracking
        [
            'scene.viewChanged',
            'camera.lens',
            'camera.tonemapping',
            'bgClr',
            'render.backgroundImage',
            'render.backgroundRotation'
        ].forEach((name) => events.on(name, changed));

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
