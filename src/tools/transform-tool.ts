import type { TransformGizmo } from 'playcanvas';
import { Entity } from 'playcanvas';

import { MultiOp, PlacePivotOp, SetLocalFrameOp } from '../edit-ops';
import type { Events } from '../events';
import type { Pivot } from '../pivot';
import type { Scene } from '../scene';
import type { Splat } from '../splat';
import { Transform } from '../transform';

class TransformTool {
    activate: () => void;
    deactivate: () => void;

    /**
     * @param gizmo - The gizmo driving the pivot.
     * @param events - The editor events.
     * @param scene - The scene.
     * @param editsPivot - Whether a drag that starts with Shift held moves the pivot
     * itself (the selected layer's local frame) instead of the selection.
     */
    constructor(gizmo: TransformGizmo, events: Events, scene: Scene, editsPivot = false) {
        let pivot: Pivot;
        let active = false;
        let dragging = false;

        // Shift as the last pointer went down: the gizmo's own pointerdown listener
        // starts the drag, and this capture listener runs before it
        let shiftDown = false;
        scene.canvas.addEventListener(
            'pointerdown',
            (event: PointerEvent) => {
                shiftDown = event.shiftKey;
            },
            { capture: true }
        );

        // the layer whose pivot this drag moves, or null when it moves the selection
        let pivotSplat: Splat | null = null;
        const pivotTransform = new Transform();
        // the pivot as the drag started, which can differ from the one the layer's
        // frame gives (a double-click places the pivot without changing the frame)
        const pivotStart = new Transform();

        // create the transform pivot
        const pivotEntity = new Entity('gizmoPivot');
        scene.app.root.addChild(pivotEntity);

        gizmo.on('render:update', () => {
            scene.forceRender = true;
        });

        gizmo.on('transform:start', () => {
            dragging = true;
            // decided once per drag: releasing Shift mid-drag doesn't switch modes
            pivotSplat = editsPivot && shiftDown ? ((events.invoke('selection') as Splat) ?? null) : null;
            if (pivotSplat) {
                pivotStart.copy(pivot.transform);
            } else {
                pivot.start();
            }
        });

        gizmo.on('transform:move', () => {
            if (pivotSplat) {
                // place, not move: the pivot and transform panel follow the gizmo
                // without the transform handler moving the selection
                pivotTransform.set(
                    pivotEntity.getLocalPosition(),
                    pivotEntity.getLocalRotation(),
                    pivotEntity.getLocalScale()
                );
                pivot.place(pivotTransform);
            } else {
                pivot.moveTRS(
                    pivotEntity.getLocalPosition(),
                    pivotEntity.getLocalRotation(),
                    pivotEntity.getLocalScale()
                );
            }
            scene.forceRender = true;
        });

        gizmo.on('transform:end', () => {
            const splat = pivotSplat;
            pivotSplat = null;
            dragging = false;

            if (!splat) {
                pivot.end();
                return;
            }

            // the pivot back into the layer's local frame (see Splat.getPivot):
            // position = entity transform * origin, rotation = entity rotation * frame
            const { entity } = splat;
            const newOrigin = entity.getLocalTransform().clone().invert().transformPoint(pivot.transform.position);
            const newFrame = entity.getLocalRotation().clone().invert().mul(pivot.transform.rotation).normalize();

            // q and -q are the same rotation: keep the old frame's sign so a drag
            // that changes nothing adds no undo step
            const oldFrame = splat.localFrame;
            if (
                newFrame.x * oldFrame.x + newFrame.y * oldFrame.y + newFrame.z * oldFrame.z + newFrame.w * oldFrame.w <
                0
            ) {
                newFrame.set(-newFrame.x, -newFrame.y, -newFrame.z, -newFrame.w);
            }

            if (
                splat.localFrameOrigin.equalsApprox(newOrigin) &&
                oldFrame.equalsApprox(newFrame) &&
                pivotStart.equals(pivot.transform)
            ) {
                return;
            }

            // Undo runs these in reverse: restoring the frame re-places the pivot
            // where the frame puts it, then the pivot goes back to where the drag
            // started. Redo places the pivot, then the frame puts it in the same spot.
            events.fire(
                'edit.add',
                new MultiOp([
                    new PlacePivotOp({ pivot, oldt: pivotStart.clone(), newt: pivot.transform.clone() }),
                    new SetLocalFrameOp({
                        splat,
                        oldOrigin: splat.localFrameOrigin.clone(),
                        oldFrame: oldFrame.clone(),
                        newOrigin,
                        newFrame
                    })
                ])
            );
        });

        // reattach the gizmo to the pivot
        const reattach = () => {
            if (!active || !events.invoke('selection')) {
                if (gizmo.enabled) {
                    gizmo.detach();
                }
            } else if (!dragging) {
                pivot = events.invoke('pivot') as Pivot;
                pivotEntity.setLocalPosition(pivot.transform.position);
                pivotEntity.setLocalRotation(pivot.transform.rotation);
                pivotEntity.setLocalScale(pivot.transform.scale);
                gizmo.attach([pivotEntity]);
            }
        };

        events.on('tool.coordSpace', (coordSpace: string) => {
            gizmo.coordSpace = coordSpace as 'local' | 'world';
            // the gizmo only requests a redraw from within a frame, so with
            // on-demand rendering the reorientation needs a forced frame
            scene.forceRender = true;
        });

        // set the gizmo size to remain a constant size in screen space.
        // called in response to changes in canvas size
        const updateGizmoSize = () => {
            const { camera, canvas } = scene;
            if (camera.ortho) {
                gizmo.size = 1125 / canvas.clientHeight;
            } else {
                gizmo.size = 1200 / Math.max(canvas.clientWidth, canvas.clientHeight);
            }
        };
        updateGizmoSize();
        events.on('camera.resize', updateGizmoSize);
        events.on('camera.ortho', updateGizmoSize);

        this.activate = () => {
            active = true;

            reattach();

            events.on('pivot.placed', reattach);
            events.on('pivot.moved', reattach);
            events.on('selection.changed', reattach);
        };

        this.deactivate = () => {
            active = false;
            reattach();

            events.off('pivot.placed', reattach);
            events.off('pivot.moved', reattach);
            events.off('selection.changed', reattach);
        };

        // initialize coodinate space
        gizmo.coordSpace = events.invoke('tool.coordSpace');
    }
}

export { TransformTool };
