import type { Events } from './events';

const IS_SCENE_DIRTY = 'supersplat:is-scene-dirty';
const NAVIGATE_HOME = 'supersplat:navigate-home';

interface IsSceneDirtyQuery {
    type: typeof IS_SCENE_DIRTY;
}

interface IsSceneDirtyResponse {
    type: typeof IS_SCENE_DIRTY;
    result: boolean;
}

const isSceneDirtyQuery = (data: unknown): data is IsSceneDirtyQuery => {
    return data && typeof data === 'object' && (data as IsSceneDirtyQuery).type === IS_SCENE_DIRTY;
};

// Browsers look for the manifest on the top-level page. Use the standalone
// editor's manifest so file launches reach its launchQueue.
const exposeEditorManifest = () => {
    // frameElement is null for standalone and cross-origin embeds.
    const host = window.frameElement?.ownerDocument;
    if (
        !host ||
        host.defaultView !== window.top ||
        host.location.origin !== 'https://superspl.at' ||
        !['/editor', '/editor/'].includes(host.location.pathname)
    ) {
        return;
    }

    const selector = 'link[rel~="manifest" i]';
    const manifest = document.querySelector<HTMLLinkElement>(selector);
    if (!manifest || host.querySelector(selector)) return;

    const link = host.createElement('link');
    link.rel = 'manifest';
    link.href = manifest.href; // resolve against the editor's base before attaching to the host
    host.head.append(link);

    // The host can navigate away by removing the iframe without a page load.
    window.addEventListener('pagehide', (event) => {
        if (!event.persisted) link.remove();
    });
};

const registerIframeApi = (events: Events) => {
    exposeEditorManifest();

    window.addEventListener('message', (event: MessageEvent) => {
        const source = event.source as Window | null;
        if (!source) {
            return;
        }

        if (isSceneDirtyQuery(event.data)) {
            const response: IsSceneDirtyResponse = {
                type: IS_SCENE_DIRTY,
                result: events.invoke('scene.dirty') as boolean
            };
            source.postMessage(response, event.origin);
        }
    });
};

interface NavigateHomeRequest {
    type: typeof NAVIGATE_HOME;
}

const isEmbedded = () => window.parent !== window;

// The embedding page's origin: the referrer when the browser sends one, else
// our own origin (superspl.at serves the editor from the same host). Never '*'.
const hostOrigin = () => {
    try {
        return document.referrer ? new URL(document.referrer).origin : window.location.origin;
    } catch {
        return window.location.origin;
    }
};

// The menubar logo. Embedded (superspl.at/editor), the host decides how to
// leave — it owns navigation, the unsaved-changes guard and any transition.
// Standalone, go to the SuperSplat site directly.
const requestNavigateHome = () => {
    if (isEmbedded()) {
        const request: NavigateHomeRequest = { type: NAVIGATE_HOME };
        window.parent.postMessage(request, hostOrigin());
        return;
    }
    window.location.assign('https://superspl.at/');
};

export { registerIframeApi, requestNavigateHome };
