import { Container } from '@playcanvas/pcui';

import type { Events } from '../events';

// rule-of-thirds guide lines over the viewport, for framing shots. Drawn in the
// DOM, so they never reach a render or export.
class ThirdsOverlay extends Container {
    constructor(events: Events) {
        super({
            id: 'thirds-overlay',
            hidden: true
        });

        for (const cls of ['thirds-v1', 'thirds-v2', 'thirds-h1', 'thirds-h2']) {
            const line = document.createElement('div');
            line.className = `thirds-line ${cls}`;
            this.dom.appendChild(line);
        }

        events.function('view.thirds', () => !this.hidden);

        events.on('view.setThirds', (value: boolean) => {
            if (value !== !this.hidden) {
                this.hidden = !value;
                events.fire('view.thirds', value);
            }
        });
    }
}

export { ThirdsOverlay };
