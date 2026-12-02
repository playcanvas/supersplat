// select.mask / select.applyMask must apply a mask only to the splat it was
// computed for, not to whatever the current selection is.
import assert from 'node:assert/strict';

import { CommandQueue } from './.build/src/command-queue.js';
import { EditHistory } from './.build/src/edit-history.js';
import { registerEditorEvents } from './.build/src/editor.js';
import { Events } from './.build/src/events.js';
import { GaussianInstances } from './.build/src/gaussian-instances.js';

const makeSplat = (count) => {
    const device = {
        buffers: new Set(),
        _vram: { sb: 0 },
        createBufferImpl: () => ({ allocate() {}, write() {}, destroy() {} })
    };
    return {
        visible: true,
        scene: {},
        instances: new GaussianInstances(device, count),
        async updateState() {
            this.instances.flush();
        }
    };
};

const checks = {
    async 'select.applyMask applies a splat\'s mask to that splat, not the current selection'() {
        globalThis.window ??= { addEventListener() {} };
        const events = new Events();
        const queue = new CommandQueue();
        const history = new EditHistory(events, queue);
        const a = makeSplat(3);
        const b = makeSplat(8);
        let selected = b;
        events.function('selection', () => selected);
        // registration snapshots the view colours
        for (const name of ['bgClr', 'selectedClr', 'unselectedClr', 'lockedClr']) {
            events.function(name, () => ({ r: 0, g: 0, b: 0, a: 1 }));
        }
        events.function('camera.lens', () => ({}));
        const scene = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (t[k] = new Proxy(function () {}, { get: (_, k2) => (k2 === 'then' ? undefined : scene), apply: () => undefined }))) });
        registerEditorEvents(events, history, scene, {});

        // mask computed for `a` (3 gaussians) while `b` is the current selection
        const mask = new Uint8Array([255, 0, 255]);
        await queue.enqueue(ctx => events.invoke('select.applyMask', ctx, 'set', mask, a));

        assert.equal(a.instances.numSelected, 2);
        assert.equal(b.instances.numSelected, 0);

        // without a target the current selection is still used
        selected = a;
        await queue.enqueue(ctx => events.invoke('select.applyMask', ctx, 'set', new Uint8Array([0, 255, 0]), undefined));
        assert.equal(a.instances.numSelected, 1);
        a.instances.destroy();
        b.instances.destroy();
    }
};

export { checks as selectMaskChecks };
