import { BooleanInput, ColorPicker, Container, Label, SelectInput, SliderInput } from '@playcanvas/pcui';
import { Color } from 'playcanvas';

import type { AntiAliasMode } from '../editor-splat-resource';
import type { Events } from '../events';

import { i18n } from './localization';
import closeSvg from './svg/close.svg';
import resetSvg from './svg/reset.svg';
import type { Tooltips } from './tooltips';

const createSvg = (svgString: string) => {
    const decodedStr = decodeURIComponent(svgString.substring('data:image/svg+xml,'.length));
    return new DOMParser().parseFromString(decodedStr, 'image/svg+xml').documentElement;
};

// application preferences: how the editor behaves for the user, as opposed to
// the viewport state on the mode toolbar and in the overlays panel, and to the
// document's settings (how the scene looks) in the scene panel
class SettingsPanel extends Container {
    constructor(events: Events, tooltips: Tooltips, args = {}) {
        args = {
            ...args,
            id: 'settings-panel',
            class: ['panel', 'options-panel'],
            hidden: true
        };

        super(args);

        // stop pointer events bubbling
        ['pointerdown', 'pointerup', 'pointermove', 'wheel', 'dblclick'].forEach((eventName) => {
            this.dom.addEventListener(eventName, (event: Event) => event.stopPropagation());
        });

        // header

        const header = new Container({
            class: 'panel-header'
        });

        const icon = new Label({
            text: '\uE283',
            class: 'panel-header-icon'
        });

        const label = new Label({
            class: 'panel-header-label'
        });
        i18n.bindText(label, 'panel.settings');

        const resetButton = new Container({
            class: ['panel-header-button', 'panel-header-reset-button']
        });
        resetButton.dom.appendChild(createSvg(resetSvg));
        resetButton.dom.setAttribute('role', 'button');
        resetButton.dom.setAttribute('tabindex', '0');
        i18n.onChange(() => resetButton.dom.setAttribute('aria-label', i18n.t('panel.settings.reset')), resetButton);
        resetButton.dom.addEventListener('keydown', (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                resetButton.dom.click();
            }
        });

        const closeButton = new Container({
            class: 'panel-header-button'
        });
        closeButton.dom.appendChild(createSvg(closeSvg));
        closeButton.dom.setAttribute('role', 'button');
        closeButton.dom.setAttribute('tabindex', '0');
        i18n.onChange(() => closeButton.dom.setAttribute('aria-label', i18n.t('panel.close')), closeButton);
        closeButton.dom.addEventListener('keydown', (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                closeButton.dom.click();
            }
        });

        header.append(icon);
        header.append(label);
        header.append(resetButton);
        header.append(closeButton);

        // section bars share the panel-header styling, like the scene
        // manager's transform header
        const sectionHeader = (key: string) => {
            const section = new Container({
                class: ['panel-header', 'options-panel-section']
            });
            const sectionLabel = new Label({
                class: 'panel-header-label'
            });
            i18n.bindText(sectionLabel, key);
            section.append(sectionLabel);
            return section;
        };

        // toggle rows flip on a click anywhere in the row, not just the switch
        const rowToggles = (row: Container, toggle: BooleanInput) => {
            row.class.add('options-panel-row-clickable');
            row.dom.addEventListener('click', (event: MouseEvent) => {
                if (toggle.enabled && !toggle.dom.contains(event.target as Node)) {
                    toggle.value = !toggle.value;
                }
            });
        };

        // language

        const languageRow = new Container({
            class: 'settings-panel-row'
        });

        const languageLabel = new Label({
            class: 'settings-panel-row-label'
        });
        i18n.bindText(languageLabel, 'panel.settings.language');

        const languageSelection = new SelectInput({
            class: 'settings-panel-row-select',
            // 'auto' unless the user has explicitly pinned a language
            defaultValue: i18n.storedLanguage ?? 'auto'
        });
        // 'auto' label follows the language; the per-language names are shown in
        // their native form so they're recognisable regardless of current UI lang
        i18n.bindOptions(languageSelection, () => [
            { v: 'auto', t: i18n.t('panel.settings.language.auto') },
            ...i18n.languages.map((l) => ({ v: l.code, t: l.name }))
        ]);

        // switch language live (no reload). a stored choice persists across
        // sessions; 'auto' clears it and reverts to the browser locale.
        languageSelection.on('change', (value: string) => {
            i18n.setLanguage(value === 'auto' ? null : value);
        });

        languageRow.append(languageLabel);
        languageRow.append(languageSelection);

        // fov auto dolly

        const fovDollyRow = new Container({
            class: 'settings-panel-row'
        });

        const fovDollyLabel = new Label({
            class: 'settings-panel-row-label'
        });
        i18n.bindText(fovDollyLabel, 'panel.settings.fov-dolly');

        const fovDollyToggle = new BooleanInput({
            type: 'toggle',
            class: 'settings-panel-row-toggle',
            value: false
        });

        fovDollyRow.append(fovDollyLabel);
        fovDollyRow.append(fovDollyToggle);

        // a label + control row
        const settingsRow = (labelKey: string, control: Container | SliderInput | SelectInput) => {
            const row = new Container({ class: 'settings-panel-row' });
            const label = new Label({ class: 'settings-panel-row-label' });
            i18n.bindText(label, labelKey);
            row.append(label);
            row.append(control);
            return { row, label };
        };

        // sh bands: the viewport's colour detail (renders use every band)
        const shBandsSlider = new SliderInput({
            class: 'settings-panel-row-slider',
            min: 0,
            max: 4,
            precision: 0,
            value: 4
        });
        const shBands = settingsRow('panel.settings.sh-bands', shBandsSlider);

        // sort mode: the viewport's blend order
        const sortModeSelection = new SelectInput({
            class: 'settings-panel-row-select',
            defaultValue: 'radial'
        });
        i18n.bindOptions(sortModeSelection, () => [
            { v: 'radial', t: i18n.t('panel.settings.sort-mode.radial') },
            { v: 'depth', t: i18n.t('panel.settings.sort-mode.depth') }
        ]);
        const sortMode = settingsRow('panel.settings.sort-mode', sortModeSelection);

        // the camera: field of view and tone mapping, saved with the document
        // (also in the render window's camera strip)
        const fovSlider = new SliderInput({
            class: 'settings-panel-row-slider',
            min: 10,
            max: 120,
            precision: 1,
            value: 60
        });
        const fov = settingsRow('panel.settings.fov', fovSlider);

        // SliderInput rounds an assigned value to its precision and fires change;
        // don't send that rounded echo back to the camera, or an animated fov
        // snaps to tenths of a degree each frame
        let showingFov = false;
        const showFov = (value: number) => {
            showingFov = true;
            fovSlider.value = value;
            showingFov = false;
        };

        const tonemappingSelection = new SelectInput({
            class: 'settings-panel-row-select',
            defaultValue: 'linear'
        });
        i18n.bindOptions(tonemappingSelection, () => [
            { v: 'linear', t: i18n.t('panel.settings.tone-mapping.linear') },
            { v: 'neutral', t: i18n.t('panel.settings.tone-mapping.neutral') },
            { v: 'aces', t: i18n.t('panel.settings.tone-mapping.aces') },
            { v: 'aces2', t: i18n.t('panel.settings.tone-mapping.aces2') },
            { v: 'filmic', t: i18n.t('panel.settings.tone-mapping.filmic') },
            { v: 'hejl', t: i18n.t('panel.settings.tone-mapping.hejl') }
        ]);
        const tonemapping = settingsRow('panel.settings.tone-mapping', tonemappingSelection);

        // anti-aliasing compensation: saved with the document
        const antiAliasSelection = new SelectInput({
            class: 'settings-panel-row-select',
            defaultValue: 'on'
        });
        i18n.bindOptions(antiAliasSelection, () => [
            { v: 'auto', t: i18n.t('panel.settings.anti-alias.auto') },
            { v: 'on', t: i18n.t('panel.settings.anti-alias.on') },
            { v: 'off', t: i18n.t('panel.settings.anti-alias.off') }
        ]);
        const antiAlias = settingsRow('panel.settings.anti-alias', antiAliasSelection);

        // minimum projected splat size

        const minSplatSizeRow = new Container({
            class: 'settings-panel-row'
        });

        const minSplatSizeLabel = new Label({
            class: 'settings-panel-row-label'
        });
        i18n.bindText(minSplatSizeLabel, 'panel.settings.min-splat-size');

        // the projector's 0.3px² low-pass floor keeps every splat at least
        // ~1.55px across, so values up to there cull nothing
        const minSplatSizeSlider = new SliderInput({
            class: 'settings-panel-row-slider',
            min: 0,
            max: 5,
            precision: 1,
            value: 2
        });

        minSplatSizeRow.append(minSplatSizeLabel);
        minSplatSizeRow.append(minSplatSizeSlider);

        // camera fly speed

        const cameraFlySpeedRow = new Container({
            class: 'settings-panel-row'
        });

        const cameraFlySpeedLabel = new Label({
            class: 'settings-panel-row-label'
        });
        i18n.bindText(cameraFlySpeedLabel, 'panel.settings.fly-speed');

        const cameraFlySpeedSlider = new SliderInput({
            class: 'settings-panel-row-slider',
            min: 0.1,
            max: 30,
            precision: 1,
            value: 1
        });

        cameraFlySpeedRow.append(cameraFlySpeedLabel);
        cameraFlySpeedRow.append(cameraFlySpeedSlider);

        // stochastic alpha

        const stochasticRow = new Container({
            class: 'settings-panel-row'
        });

        const stochasticLabel = new Label({
            class: 'settings-panel-row-label'
        });
        i18n.bindText(stochasticLabel, 'panel.settings.stochastic-alpha');

        const stochasticSelection = new SelectInput({
            class: 'settings-panel-row-select',
            defaultValue: 'auto'
        });
        i18n.bindOptions(stochasticSelection, () => [
            { v: 'disabled', t: i18n.t('panel.settings.stochastic-alpha.disabled') },
            { v: 'enabled', t: i18n.t('panel.settings.stochastic-alpha.enabled') },
            { v: 'movement', t: i18n.t('panel.settings.stochastic-alpha.movement') },
            { v: 'auto', t: i18n.t('panel.settings.stochastic-alpha.auto') }
        ]);

        stochasticRow.append(stochasticLabel);
        stochasticRow.append(stochasticSelection);

        rowToggles(fovDollyRow, fovDollyToggle);

        // the editor's colours: selection, unselected markers, locked (the
        // background is saved with the document, in the scene panel)

        const colorsRow = new Container({
            class: 'settings-panel-row'
        });

        const colorsLabel = new Label({
            class: 'settings-panel-row-label'
        });
        i18n.bindText(colorsLabel, 'panel.settings.colors');

        const colorPickers = new Container({
            class: 'settings-panel-row-pickers'
        });

        const picker = (channels: number) =>
            new ColorPicker({
                class: 'settings-panel-row-picker',
                channels,
                value: channels === 3 ? [0, 0, 0] : [0, 0, 0, 1]
            });
        const bgClrPicker = picker(3);
        const selectedClrPicker = picker(4);
        const unselectedClrPicker = picker(4);
        const lockedClrPicker = picker(4);

        colorPickers.append(bgClrPicker);
        colorPickers.append(selectedClrPicker);
        colorPickers.append(unselectedClrPicker);
        colorPickers.append(lockedClrPicker);

        colorsRow.append(colorsLabel);
        colorsRow.append(colorPickers);

        const toArray = (clr: Color) => [clr.r, clr.g, clr.b, clr.a];

        events.on('bgClr', (clr: Color) => {
            bgClrPicker.value = toArray(clr);
        });
        events.on('selectedClr', (clr: Color) => {
            selectedClrPicker.value = toArray(clr);
        });
        events.on('unselectedClr', (clr: Color) => {
            unselectedClrPicker.value = toArray(clr);
        });
        events.on('lockedClr', (clr: Color) => {
            lockedClrPicker.value = toArray(clr);
        });

        bgClrPicker.on('change', (value: number[]) => {
            events.fire('setBgClr', new Color(value[0], value[1], value[2]));
        });
        selectedClrPicker.on('change', (value: number[]) => {
            events.fire('setSelectedClr', new Color(value[0], value[1], value[2], value[3]));
        });
        unselectedClrPicker.on('change', (value: number[]) => {
            events.fire('setUnselectedClr', new Color(value[0], value[1], value[2], value[3]));
        });
        lockedClrPicker.on('change', (value: number[]) => {
            events.fire('setLockedClr', new Color(value[0], value[1], value[2], value[3]));
        });

        tooltips.register(bgClrPicker, () => i18n.t('panel.settings.background-color'), 'left');
        tooltips.register(selectedClrPicker, () => i18n.t('panel.settings.selected-color'), 'top');
        tooltips.register(unselectedClrPicker, () => i18n.t('panel.settings.unselected-color'), 'top');
        tooltips.register(lockedClrPicker, () => i18n.t('panel.settings.locked-color'), 'top');

        this.append(header);
        this.append(sectionHeader('panel.settings.section-general'));
        this.append(languageRow);
        this.append(colorsRow);
        // the camera's settings, saved with the document (also in the render window)
        this.append(sectionHeader('panel.settings.section-camera'));
        this.append(fov.row);
        this.append(tonemapping.row);
        this.append(antiAlias.row);
        // how the viewport draws, for speed: renders ignore these
        this.append(sectionHeader('panel.settings.section-viewport'));
        this.append(stochasticRow);
        this.append(sortMode.row);
        this.append(shBands.row);
        this.append(minSplatSizeRow);
        this.append(sectionHeader('panel.settings.section-navigation'));
        this.append(cameraFlySpeedRow);
        this.append(fovDollyRow);

        // handle panel visibility

        const setVisible = (visible: boolean) => {
            if (visible === this.hidden) {
                if (visible) {
                    // the camera's values don't all announce their starting state
                    showFov(events.invoke('camera.fov'));
                    tonemappingSelection.value = events.invoke('camera.tonemapping');
                }
                this.hidden = !visible;
                events.fire('settingsPanel.visible', visible);
            }
        };

        events.function('settingsPanel.visible', () => {
            return !this.hidden;
        });

        events.on('settingsPanel.setVisible', (visible: boolean) => {
            setVisible(visible);
        });

        events.on('settingsPanel.toggleVisible', () => {
            setVisible(this.hidden);
        });

        events.on('overlaysPanel.visible', (visible: boolean) => {
            if (visible) {
                setVisible(false);
            }
        });

        closeButton.on('click', () => {
            setVisible(false);
        });

        // field of view, tone mapping

        events.on('camera.fov', showFov);
        fovSlider.on('change', (value: number) => {
            if (!showingFov) events.fire('camera.setFov', value);
        });

        events.on('camera.tonemapping', (value: string) => {
            tonemappingSelection.value = value;
        });
        tonemappingSelection.on('change', (value: string) => {
            events.fire('camera.setTonemapping', value);
        });

        // sh bands, sort mode, anti-aliasing

        events.on('view.bands', (bands: number) => {
            shBandsSlider.value = bands;
        });
        shBandsSlider.on('change', (value: number) => {
            events.fire('view.setBands', value);
        });

        events.on('view.sortMode', (value: string) => {
            sortModeSelection.value = value;
        });
        sortModeSelection.on('change', (value: string) => {
            events.fire('view.setSortMode', value);
        });

        events.on('view.antiAlias', (value: string) => {
            antiAliasSelection.value = value;
        });
        antiAliasSelection.on('change', (value: AntiAliasMode) => {
            events.fire('view.setAntiAlias', value);
        });

        // minimum projected splat size

        events.on('view.minPixelSize', (value: number) => {
            minSplatSizeSlider.value = value;
        });

        minSplatSizeSlider.on('change', (value: number) => {
            events.fire('view.setMinPixelSize', value);
        });

        // camera speed

        events.on('camera.flySpeed', (value: number) => {
            cameraFlySpeedSlider.value = value;
        });

        cameraFlySpeedSlider.on('change', (value: number) => {
            events.fire('camera.setFlySpeed', value);
        });

        // fov auto dolly

        events.on('camera.fovDolly', (value: boolean) => {
            fovDollyToggle.value = value;
        });

        fovDollyToggle.on('change', (value: boolean) => {
            events.fire('camera.setFovDolly', value);
        });

        // stochastic alpha

        events.on('view.stochastic', (value: string) => {
            stochasticSelection.value = value;
        });

        stochasticSelection.on('change', (value: string) => {
            events.fire('view.setStochastic', value);
        });

        // reset preferences

        resetButton.on('click', () => {
            events.fire('preferences.reset', 'preferences');
        });

        // reset reverts language to automatic; sync the selector (its change
        // handler makes the equivalent setLanguage(null) call idempotently)
        events.on('preferences.reset', (group?: string) => {
            if (!group || group === 'preferences') {
                languageSelection.value = 'auto';
            }
        });

        // tooltips
        tooltips.register(resetButton, () => i18n.t('panel.settings.reset'), 'left');
        tooltips.register(closeButton, () => i18n.t('panel.close'), 'left');

        // row help: what each setting controls
        const help = (localeKey: string) => () => i18n.t(localeKey);
        tooltips.register(languageLabel, help('panel.settings.language.tooltip'), 'top');
        tooltips.register(minSplatSizeLabel, help('panel.settings.min-splat-size.tooltip'), 'top');
        tooltips.register(shBands.label, help('panel.settings.sh-bands.tooltip'), 'top');
        tooltips.register(sortMode.label, help('panel.settings.sort-mode.tooltip'), 'top');
        tooltips.register(antiAlias.label, help('panel.settings.anti-alias.tooltip'), 'top');
        tooltips.register(fov.label, help('panel.settings.fov.tooltip'), 'top');
        tooltips.register(tonemapping.label, help('panel.settings.tone-mapping.tooltip'), 'top');
        tooltips.register(stochasticLabel, help('panel.settings.stochastic-alpha.tooltip'), 'top');
        tooltips.register(cameraFlySpeedLabel, help('panel.settings.fly-speed.tooltip'), 'top');
        tooltips.register(fovDollyLabel, help('panel.settings.fov-dolly.tooltip'), 'top');
    }
}

export { SettingsPanel };
