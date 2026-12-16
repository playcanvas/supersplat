import { Button, Container, Element, NumericInput, SelectInput } from '@playcanvas/pcui';

import type { Events } from '../events';
import { shiftFrames, stretchFrames } from '../key-retime';
import type { ShortcutManager } from '../shortcut-manager';

import { i18n } from './localization';
import keyEaseSvg from './svg/key-ease.svg';
import keyEqualizeSvg from './svg/key-equalize.svg';
import keyNextSvg from './svg/key-next.svg';
import keyPrevSvg from './svg/key-prev.svg';
import type { Tooltips } from './tooltips';

const createSvg = (svgString: string) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement;
};

// the top of the strip, where the keys sit: dragging there selects keys
// instead of scrubbing
const KEY_LANE_HEIGHT = 18;

class Ticks extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            id: 'ticks'
        };

        super(args);

        const workArea = new Container({
            id: 'ticks-area'
        });

        this.append(workArea);

        let frameFromOffset: (offset: number) => number;
        let moveCursor: (frame: number) => void;

        // pcui wrappers around key markers, kept so their tooltips unregister
        // (via the destroy event) when the timeline is rebuilt
        let keyElements: Element[] = [];

        // key markers by frame, to show keys being dragged or selected
        let keyLabels = new Map<number, HTMLElement>();

        const selectedFrames = () => (events.invoke('track.selection') as number[]).slice();

        // mark the selected keys (or the keys a selection drag would select)
        const showSelection = (frames: readonly number[]) => {
            const selected = new Set(frames);
            keyLabels.forEach((label, frame) => label.classList.toggle('selected', selected.has(frame)));
        };

        // rebuild the timeline
        const rebuild = () => {
            // clear existing labels
            keyElements.forEach((el) => el.destroy());
            keyElements = [];
            keyLabels = new Map();
            workArea.dom.innerHTML = '';

            const numFrames = events.invoke('timeline.frames');
            const currentFrame = events.invoke('timeline.frame');

            const padding = 20;
            const width = this.dom.getBoundingClientRect().width - padding * 2;

            // round the smallest step that keeps labels ~50px apart up to the
            // 1/2/5 * 10^n series so labels land on round frame numbers
            const minStep = Math.max(1, numFrames / Math.max(1, Math.floor(width / 50)));
            const magnitude = 10 ** Math.floor(Math.log10(minStep));
            const labelStep = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= minStep) ?? 10 * magnitude;

            // subdivide labels with minor ticks (fifths, or halves for 1/2 steps)
            const tickStep = labelStep === 1 ? 0 : labelStep / (labelStep % 5 === 0 ? 5 : 2);

            const offsetFromFrame = (frame: number) => {
                return padding + Math.floor((frame / (numFrames - 1)) * width);
            };

            frameFromOffset = (offset: number) => {
                return Math.max(0, Math.min(numFrames - 1, Math.floor(((offset - padding) / width) * (numFrames - 1))));
            };

            // timeline labels

            for (let frame = 0; frame < numFrames; frame += labelStep) {
                const label = document.createElement('div');
                label.classList.add('time-label');
                label.style.left = `${offsetFromFrame(frame)}px`;
                label.textContent = frame.toString();
                workArea.dom.appendChild(label);
            }

            // minor ticks

            if (tickStep > 0) {
                for (let frame = tickStep; frame < numFrames; frame += tickStep) {
                    if (frame % labelStep !== 0) {
                        const tick = document.createElement('div');
                        tick.classList.add('time-tick');
                        tick.style.left = `${offsetFromFrame(frame)}px`;
                        workArea.dom.appendChild(tick);
                    }
                }
            }

            // keys - get from active track
            const keys = (events.invoke('track.keys') as number[]) ?? [];
            const eased = new Set((events.invoke('track.easedKeys') as number[]) ?? []);

            // keys at frame >= numFrames don't play (the spline ignores them);
            // pin them just past the right end of the strip instead of hiding them
            const inRangeKeys = keys.filter((k) => k < numFrames);
            const outOfRangeKeys = keys.filter((k) => k >= numFrames).sort((a, b) => a - b);

            // center of a pinned marker: 10px right of the last frame, staggered
            // 2px per extra marker, capped so the 8px diamond stays inside the
            // 20px right padding
            const pinnedOffset = (index: number) => {
                return padding + width + 10 + Math.min(index, 3) * 2;
            };

            const createKey = (keyFrame: number, pinnedIndex = -1) => {
                const outOfRange = pinnedIndex !== -1;

                const label = document.createElement('div');
                label.classList.add('time-label', 'key');
                if (outOfRange) {
                    label.classList.add('out-of-range');
                }
                if (eased.has(keyFrame)) {
                    label.classList.add('eased');
                }
                label.style.left = `${outOfRange ? pinnedOffset(pinnedIndex) : offsetFromFrame(keyFrame)}px`;
                label.dataset.frame = keyFrame.toString();

                const wrapper = new Element({ dom: label });
                tooltips.register(
                    wrapper,
                    () =>
                        outOfRange
                            ? i18n.t('tooltip.timeline.key-out-of-range', { frame: keyFrame })
                            : i18n.t('tooltip.timeline.key'),
                    'top'
                );
                keyElements.push(wrapper);
                keyLabels.set(keyFrame, label);

                // a drag moves the key, or every selected key when it is one
                // of them; shift copies the key; alt on the first or last of
                // several selected keys stretches them about the other end
                type Drag = {
                    mode: 'move' | 'copy' | 'stretch';
                    frames: number[];
                    targets: number[];
                    anchor: number;
                    // where the pointer went down, and the key's place then
                    startX: number;
                    startLeft: number;
                    // the pointer has travelled far enough to be a drag, not a click
                    moved: boolean;
                };
                let drag: Drag | null = null;
                let clone: HTMLElement = null;

                label.addEventListener('pointerdown', (event) => {
                    if (!drag && event.isPrimary) {
                        const selected = selectedFrames();
                        const isSelected = selected.includes(keyFrame);
                        const isEnd = keyFrame === selected[0] || keyFrame === selected[selected.length - 1];

                        let mode: Drag['mode'] = 'move';
                        if (event.shiftKey) {
                            mode = 'copy';
                        } else if (event.altKey && isSelected && isEnd && selected.length > 1) {
                            mode = 'stretch';
                        }
                        const frames = mode !== 'copy' && isSelected ? selected : [keyFrame];
                        const anchor = keyFrame === frames[0] ? frames[frames.length - 1] : frames[0];
                        drag = {
                            mode,
                            frames,
                            targets: frames.slice(),
                            anchor,
                            startX: event.clientX,
                            startLeft: parseInt(label.style.left, 10),
                            moved: false
                        };

                        label.setPointerCapture(event.pointerId);
                        event.stopPropagation();
                        // alt+drag would otherwise start a browser drag or text selection
                        event.preventDefault();

                        if (mode === 'copy') {
                            // create a visual clone to drag; original stays in place
                            clone = document.createElement('div');
                            clone.classList.add('time-label', 'key', 'dragging');
                            clone.style.left = label.style.left;
                            workArea.dom.appendChild(clone);
                            label.classList.add('copying');
                        } else {
                            label.classList.add('dragging');
                        }
                    }
                });

                label.addEventListener('pointermove', (event: PointerEvent) => {
                    if (drag) {
                        const travel = event.clientX - drag.startX;
                        drag.moved ||= Math.abs(travel) > 3;
                        if (!drag.moved) return;
                        const toFrame = frameFromOffset(drag.startLeft + travel);
                        if (drag.mode === 'copy') {
                            drag.targets = [toFrame];
                            clone.style.left = `${offsetFromFrame(toFrame)}px`;
                        } else {
                            drag.targets =
                                drag.mode === 'stretch'
                                    ? stretchFrames(drag.frames, drag.anchor, keyFrame, toFrame)
                                    : shiftFrames(drag.frames, toFrame - keyFrame, numFrames - 1);
                            // show the keys where they would land
                            drag.frames.forEach((frame, i) => {
                                const target = drag.targets[i];
                                const el = keyLabels.get(frame);
                                // once dragged, a key shows where it will land,
                                // pinned again if that is past the end
                                el.classList.toggle('out-of-range', target >= numFrames);
                                el.style.left = `${target >= numFrames ? pinnedOffset(0) : offsetFromFrame(target)}px`;
                            });
                        }
                    } else {
                        // hint that ctrl+click overwrites the key with the current pose
                        label.classList.toggle('stamping', event.ctrlKey);
                    }
                });

                const endDrag = (event: PointerEvent, commit: boolean) => {
                    if (!drag || !event.isPrimary) return;
                    const { mode, frames, targets } = drag;
                    drag = null;
                    clone = null;
                    if (label.hasPointerCapture(event.pointerId)) {
                        label.releasePointerCapture(event.pointerId);
                    }

                    // put the strip back as the track has it before firing
                    // events: their handlers rebuild it again with the result
                    rebuild();
                    if (!commit) return;

                    const moved = targets.some((target, i) => target !== frames[i]);
                    if (!moved) {
                        if (event.ctrlKey) {
                            // ctrl+click without dragging: overwrite this key
                            // with the current camera pose
                            events.fire('track.addKey', keyFrame);
                        } else if (event.shiftKey) {
                            // shift+click adds the key to the selection, or takes it out
                            const selected = selectedFrames();
                            events.fire(
                                'track.setSelection',
                                selected.includes(keyFrame)
                                    ? selected.filter((frame) => frame !== keyFrame)
                                    : [...selected, keyFrame]
                            );
                        } else {
                            events.fire('track.setSelection', [keyFrame]);
                        }
                    } else if (mode === 'copy') {
                        events.fire('track.copyKey', keyFrame, targets[0]);
                    } else if (frames.length === 1) {
                        events.fire('track.moveKey', keyFrame, targets[0]);
                    } else {
                        events.fire(
                            'track.moveKeys',
                            frames.map((frame, i) => [frame, targets[i]])
                        );
                    }
                };

                label.addEventListener('pointerup', (event: PointerEvent) => endDrag(event, true));
                label.addEventListener('pointercancel', (event: PointerEvent) => endDrag(event, false));

                workArea.dom.appendChild(label);
            };

            inRangeKeys.forEach((keyFrame: number) => {
                createKey(keyFrame);
            });

            // ascending order so the marker for the largest frame renders topmost
            outOfRangeKeys.forEach((keyFrame: number, index: number) => {
                createKey(keyFrame, index);
            });

            showSelection(selectedFrames());

            // cursor

            const cursor = document.createElement('div');
            cursor.classList.add('time-label', 'cursor');
            cursor.style.left = `${offsetFromFrame(currentFrame)}px`;
            cursor.textContent = currentFrame.toString();
            workArea.dom.appendChild(cursor);

            moveCursor = (frame: number) => {
                cursor.style.left = `${offsetFromFrame(frame)}px`;
                cursor.textContent = frame.toString();
            };
        };

        // handle scrubbing, and selecting keys: a drag that starts in the key
        // lane draws a box that selects the keys under it (added to the
        // selection with shift); a click there moves the playhead as anywhere
        // else and clears the selection

        let scrubbing = false;
        let selecting: { start: number; box: HTMLElement | null; keep: number[]; frames: number[] } | null = null;

        workArea.dom.addEventListener('pointerdown', (event: PointerEvent) => {
            if (scrubbing || selecting || !event.isPrimary) return;
            workArea.dom.setPointerCapture(event.pointerId);
            if (event.offsetY < KEY_LANE_HEIGHT && keyLabels.size > 0) {
                const keep = event.shiftKey ? selectedFrames() : [];
                selecting = { start: event.offsetX, box: null, keep, frames: keep };
            } else {
                scrubbing = true;
                events.fire('timeline.setFrame', frameFromOffset(event.offsetX));
            }
        });

        workArea.dom.addEventListener('pointermove', (event: PointerEvent) => {
            if (scrubbing) {
                events.fire('timeline.setFrame', frameFromOffset(event.offsetX));
            } else if (selecting) {
                const left = Math.min(selecting.start, event.offsetX);
                const right = Math.max(selecting.start, event.offsetX);
                // a few pixels of movement tell a drag from a click
                if (!selecting.box && right - left > 3) {
                    selecting.box = document.createElement('div');
                    selecting.box.classList.add('key-select-box');
                    workArea.dom.appendChild(selecting.box);
                }
                if (selecting.box) {
                    selecting.box.style.left = `${left}px`;
                    selecting.box.style.width = `${right - left}px`;
                    const inside = [...keyLabels]
                        .filter(([, label]) => {
                            const x = parseInt(label.style.left, 10);
                            return x >= left && x <= right;
                        })
                        .map(([frame]) => frame);
                    selecting.frames = [...selecting.keep, ...inside];
                    showSelection(selecting.frames);
                }
            }
        });

        const endPointer = (event: PointerEvent, commit: boolean) => {
            if (!event.isPrimary) return;
            if (workArea.dom.hasPointerCapture(event.pointerId)) {
                workArea.dom.releasePointerCapture(event.pointerId);
            }
            scrubbing = false;
            if (selecting) {
                const { box, frames } = selecting;
                selecting = null;
                box?.remove();
                if (!commit) {
                    showSelection(selectedFrames());
                } else {
                    events.fire('track.setSelection', frames);
                    if (!box) {
                        events.fire('timeline.setFrame', frameFromOffset(event.offsetX));
                    }
                }
            }
        };

        workArea.dom.addEventListener('pointerup', (event: PointerEvent) => endPointer(event, true));
        workArea.dom.addEventListener('pointercancel', (event: PointerEvent) => endPointer(event, false));

        // update the stamp cursor hint when ctrl changes while already
        // hovering a key (pointermove alone misses a stationary pointer)
        const updateStamping = (down: boolean) => {
            const hovered = workArea.dom.querySelector('.key:hover');
            workArea.dom.querySelectorAll('.key.stamping').forEach((el) => {
                if (!down || el !== hovered) el.classList.remove('stamping');
            });
            if (down && hovered) hovered.classList.add('stamping');
        };

        const onCtrlDown = (event: KeyboardEvent) => {
            if (event.key === 'Control' && !event.repeat) updateStamping(true);
        };

        const onCtrlUp = (event: KeyboardEvent) => {
            if (event.key === 'Control') updateStamping(false);
        };

        // ctrl released while the window is unfocused never fires keyup
        const onBlur = () => updateStamping(false);

        window.addEventListener('keydown', onCtrlDown);
        window.addEventListener('keyup', onCtrlUp);
        window.addEventListener('blur', onBlur);

        this.on('destroy', () => {
            keyElements.forEach((el) => el.destroy());
            keyElements = [];
            window.removeEventListener('keydown', onCtrlDown);
            window.removeEventListener('keyup', onCtrlUp);
            window.removeEventListener('blur', onBlur);
        });

        // rebuild the timeline on dom resize
        new ResizeObserver(() => rebuild()).observe(workArea.dom);

        // rebuild when timeline frames change
        events.on('timeline.frames', () => {
            rebuild();
        });

        events.on('timeline.frame', (frame: number) => {
            moveCursor(frame);
        });

        // rebuild when track keys change
        events.on('track.keyAdded', () => {
            rebuild();
        });

        events.on('track.keyRemoved', () => {
            rebuild();
        });

        events.on('track.keyMoved', () => {
            rebuild();
        });

        events.on('track.keysMoved', () => {
            rebuild();
        });

        events.on('track.keyUpdated', () => {
            rebuild();
        });

        events.on('track.keysLoaded', () => {
            rebuild();
        });

        events.on('track.keysCleared', () => {
            rebuild();
        });

        events.on('track.selection', (frames: number[]) => {
            showSelection(frames);
        });
    }
}

class TimelinePanel extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            id: 'timeline-panel'
        };

        super(args);

        // play controls

        const svgButton = (svg: string, enabled = true) => {
            const button = new Button({ class: ['button', 'svg-button'], enabled });
            button.dom.appendChild(createSvg(svg));
            return button;
        };

        const prevKey = svgButton(keyPrevSvg);

        const prev = new Button({
            class: 'button',
            text: '\uE162'
        });

        const play = new Button({
            class: 'button',
            text: '\uE131'
        });

        const next = new Button({
            class: 'button',
            text: '\uE164'
        });

        const nextKey = svgButton(keyNextSvg);

        // key controls

        const addKey = new Button({
            class: 'button',
            text: '\uE120'
        });

        const removeKey = new Button({
            class: 'button',
            text: '\uE121',
            enabled: false
        });

        // tools for the selected keys: space them evenly, ease them
        const equalizeKeys = svgButton(keyEqualizeSvg, false);
        const easeKeys = svgButton(keyEaseSvg, false);

        const buttonControls = new Container({
            id: 'button-controls'
        });
        buttonControls.append(prevKey);
        buttonControls.append(prev);
        buttonControls.append(play);
        buttonControls.append(next);
        buttonControls.append(nextKey);
        buttonControls.append(addKey);
        buttonControls.append(removeKey);
        buttonControls.append(equalizeKeys);
        buttonControls.append(easeKeys);

        // settings

        const speed = new SelectInput({
            id: 'speed',
            defaultValue: 30,
            options: [
                { v: 1, t: '1 fps' },
                { v: 6, t: '6 fps' },
                { v: 12, t: '12 fps' },
                { v: 24, t: '24 fps' },
                { v: 30, t: '30 fps' },
                { v: 60, t: '60 fps' }
            ]
        });

        speed.on('change', (value: string) => {
            events.fire('timeline.setFrameRate', parseInt(value, 10));
        });

        events.on('timeline.frameRate', (frameRate: number) => {
            speed.value = frameRate.toString();
        });

        const frames = new NumericInput({
            id: 'totalFrames',
            value: 180,
            min: 1,
            max: 10000,
            precision: 0
        });

        frames.on('change', (value: number) => {
            events.fire('timeline.setFrames', value);
        });

        events.on('timeline.frames', (framesIn: number) => {
            frames.value = framesIn;
        });

        // smoothness

        const smoothness = new NumericInput({
            id: 'smoothness',
            min: 0,
            max: 1,
            step: 0.05,
            value: 1
        });

        smoothness.on('change', (value: number) => {
            events.fire('timeline.setSmoothness', value);
        });

        events.on('timeline.smoothness', (smoothnessIn: number) => {
            smoothness.value = smoothnessIn;
        });

        // loop

        const loop = new Button({
            id: 'loop',
            text: '\uE128'
        });

        loop.on('click', () => {
            events.fire('timeline.setLoop', !events.invoke('timeline.loop'));
        });

        events.on('timeline.loop', (loopIn: boolean) => {
            loop.class[loopIn ? 'add' : 'remove']('active');
        });

        if (events.invoke('timeline.loop')) {
            loop.class.add('active');
        }

        const settingsControls = new Container({
            id: 'settings-controls'
        });
        settingsControls.append(speed);
        settingsControls.append(frames);
        settingsControls.append(smoothness);
        settingsControls.append(loop);

        // append control groups

        const controlsWrap = new Container({
            id: 'controls-wrap'
        });

        const spacerL = new Container({
            class: 'spacer'
        });

        const spacerR = new Container({
            class: 'spacer'
        });
        spacerR.append(settingsControls);

        controlsWrap.append(spacerL);
        controlsWrap.append(buttonControls);
        controlsWrap.append(spacerR);

        const ticks = new Ticks(events, tooltips);

        this.append(controlsWrap);
        this.append(ticks);

        // ui handlers

        prev.on('click', (evt: MouseEvent) => {
            if (evt.shiftKey) {
                events.fire('timeline.prevKey');
            } else {
                events.fire('timeline.prevFrame');
            }
        });

        next.on('click', (evt: MouseEvent) => {
            if (evt.shiftKey) {
                events.fire('timeline.nextKey');
            } else {
                events.fire('timeline.nextFrame');
            }
        });

        prevKey.on('click', () => {
            events.fire('timeline.prevKey');
        });

        nextKey.on('click', () => {
            events.fire('timeline.nextKey');
        });

        equalizeKeys.on('click', () => {
            events.fire('track.equalizeKeys');
        });

        easeKeys.on('click', () => {
            events.fire('track.toggleKeysEase');
        });

        play.on('click', () => {
            if (events.invoke('timeline.playing')) {
                events.fire('timeline.setPlaying', false);
            } else {
                events.fire('timeline.setPlaying', true);
            }
        });

        // Sync play button icon when playing state changes (e.g. via keyboard shortcut)
        events.on('timeline.playing', (isPlaying: boolean) => {
            play.text = isPlaying ? '\uE135' : '\uE131';
        });

        addKey.on('click', () => {
            events.fire('track.addKey');
        });

        removeKey.on('click', () => {
            const frame = events.invoke('timeline.frame');
            events.fire('track.removeKey', frame);
        });

        // Helper to check if the current frame has a key
        const canDeleteKey = () => {
            const keys = (events.invoke('track.keys') as number[]) ?? [];
            const frame = events.invoke('timeline.frame');
            return keys.includes(frame);
        };

        // Update key button states
        const updateKeyButtonStates = () => {
            removeKey.enabled = canDeleteKey();

            // spacing evenly needs keys between the first and last selected
            equalizeKeys.enabled = (events.invoke('track.selection') as number[]).length > 2;

            // easing acts on the selection, else the key under the playhead,
            // and is lit when those keys all ease
            const targets = events.invoke('track.easeTargets') as number[];
            const eased = new Set(events.invoke('track.easedKeys') as number[]);
            easeKeys.enabled = targets.length > 0;
            easeKeys.class[targets.length > 0 && targets.every((frame) => eased.has(frame)) ? 'add' : 'remove'](
                'active'
            );
        };

        // Update button states when frame changes
        events.on('timeline.frame', () => {
            updateKeyButtonStates();
        });

        // Update button states when track keys change
        events.on('track.keyAdded', () => {
            updateKeyButtonStates();
        });

        events.on('track.keyRemoved', () => {
            updateKeyButtonStates();
        });

        events.on('track.keyMoved', () => {
            updateKeyButtonStates();
        });

        events.on('track.keyUpdated', () => {
            updateKeyButtonStates();
        });

        events.on('track.keysLoaded', () => {
            updateKeyButtonStates();
        });

        events.on('track.keysCleared', () => {
            updateKeyButtonStates();
        });

        events.on('track.keysMoved', () => {
            updateKeyButtonStates();
        });

        events.on('track.selection', () => {
            updateKeyButtonStates();
        });

        // cancel animation playback if user interacts with camera
        events.on('camera.controller', () => {
            if (events.invoke('timeline.playing')) {
                // stop
            }
        });

        // tooltips
        const shortcutManager: ShortcutManager = events.invoke('shortcutManager');
        const tooltip = (localeKey: string, shortcutId?: string) => () => {
            const text = i18n.t(localeKey);
            if (shortcutId) {
                const shortcut = shortcutManager.formatShortcut(shortcutId);
                if (shortcut) {
                    return i18n.formatTooltipWithShortcut(text, shortcut);
                }
            }
            return text;
        };

        tooltips.register(prevKey, tooltip('tooltip.timeline.prev-key', 'timeline.prevKey'), 'top');
        tooltips.register(nextKey, tooltip('tooltip.timeline.next-key', 'timeline.nextKey'), 'top');
        tooltips.register(equalizeKeys, () => i18n.t('tooltip.timeline.equalize-keys'), 'top');
        tooltips.register(easeKeys, () => i18n.t('tooltip.timeline.ease-keys'), 'top');
        tooltips.register(prev, tooltip('tooltip.timeline.prev-frame', 'timeline.prevFrame'), 'top');
        tooltips.register(play, tooltip('tooltip.timeline.play', 'timeline.togglePlay'), 'top');
        tooltips.register(next, tooltip('tooltip.timeline.next-frame', 'timeline.nextFrame'), 'top');
        tooltips.register(addKey, tooltip('tooltip.timeline.add-key', 'track.addKey'), 'top');
        tooltips.register(removeKey, tooltip('tooltip.timeline.remove-key', 'track.removeKey'), 'top');
        tooltips.register(speed, () => i18n.t('tooltip.timeline.frame-rate'), 'top');
        tooltips.register(frames, () => i18n.t('tooltip.timeline.total-frames'), 'top');
        tooltips.register(smoothness, () => i18n.t('tooltip.timeline.smoothness'), 'top');
        tooltips.register(loop, () => i18n.t('tooltip.timeline.loop'), 'top');
    }
}

export { TimelinePanel };
