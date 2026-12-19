// Free-fly camera around a planet centred at the origin, in metres.
// Position stays in float64; the renderer receives it split into a float32
// part and the remainder, and a rotation-only view, as production does.
// Speed follows the height above the ground, so the camera can creep along a
// rim or cross the patch quickly. Nothing stops it going under the ground.

const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a) => scale(a, 1 / (length(a) || 1));

function rotate(v, axis, angle) {
    const c = Math.cos(angle), s = Math.sin(angle);
    return add(add(scale(v, c), cross(axis, v), s), axis, dot(axis, v) * (1 - c));
}

const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'KeyC', 'Space',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight']);

export class FlyCamera {
    constructor(canvas, { fovDeg = 75, near = 0.05 } = {}) {
        this.fovDeg = fovDeg;
        this.near = near;
        this.position = [0, 0, 1];
        this.forward = [0, 0, -1];
        this.right = [1, 0, 0];
        this.up = [0, 1, 0];
        this.speedMultiplier = 1;
        this.speed = 0;
        this.heightAboveGround = 0;
        this.groundHeightAt = null; // (position) => metres above the planet radius, or null
        this.radius = 1;
        this.keys = new Set();
        this._lastUp = [0, 1, 0];
        this._look = [0, 0];
        this.view = new Float32Array(16);
        this.projection = new Float32Array(16);
        this.events = new AbortController();
        const options = { signal: this.events.signal };
        canvas.addEventListener('pointerdown', (event) => { canvas.setPointerCapture(event.pointerId); canvas.focus?.(); }, options);
        canvas.addEventListener('pointermove', (event) => {
            if (!canvas.hasPointerCapture(event.pointerId)) return;
            const k = 0.0022 * (this.fovDeg / 60);
            this._look[0] += event.movementX * k;
            this._look[1] -= event.movementY * k;
        }, options);
        canvas.addEventListener('pointerup', (event) => canvas.releasePointerCapture(event.pointerId), options);
        canvas.addEventListener('wheel', (event) => {
            event.preventDefault();
            this.speedMultiplier = Math.min(50, Math.max(0.01, this.speedMultiplier * Math.exp(-event.deltaY * 0.0015)));
        }, { ...options, passive: false });
        const typing = (event) => event.target instanceof HTMLElement && event.target.closest('input, select, textarea');
        window.addEventListener('keydown', (event) => {
            if (typing(event) || !MOVE_KEYS.has(event.code)) return;
            this.keys.add(event.code);
            event.preventDefault();
        }, options);
        window.addEventListener('keyup', (event) => this.keys.delete(event.code), options);
        window.addEventListener('blur', () => this.keys.clear(), options);
    }

    /** Look from `position` towards `target` (both planet-centred metres). */
    lookAt(position, target) {
        this.position = [...position];
        this._lastUp = normalize(position);
        this.forward = normalize(add(target, position, -1));
        this._look = [0, 0];
    }

    /** A view that can be restored with setPose (for bookmarks and benchmarks). */
    pose() { return { position: [...this.position], forward: [...this.forward] }; }
    setPose({ position, forward }) { this.lookAt(position, add(position, forward)); }

    update(deltaTime, aspect) {
        let pos = this.position;
        const up0 = normalize(pos);
        const ground = this.groundHeightAt?.(pos);
        const above = ground == null ? length(pos) - this.radius : length(pos) - this.radius - ground;
        this.heightAboveGround = above;
        const k = this.keys;
        const axis = (a, b) => (k.has(a) ? 1 : 0) - (k.has(b) ? 1 : 0);
        const boost = (k.has('ShiftLeft') || k.has('ShiftRight') ? 6 : 1) * (k.has('AltLeft') || k.has('AltRight') ? 0.15 : 1);
        this.speed = Math.max(2, Math.abs(above)) * 0.6 * this.speedMultiplier * boost;
        const step = this.speed * deltaTime;
        pos = add(pos, this.forward, (axis('KeyW', 'KeyS') + axis('ArrowUp', 'ArrowDown')) * step);
        pos = add(pos, this.right, (axis('KeyD', 'KeyA') + axis('ArrowRight', 'ArrowLeft')) * step);
        pos = add(pos, up0, ((k.has('KeyE') || k.has('Space') ? 1 : 0) - (k.has('KeyQ') || k.has('KeyC') ? 1 : 0)) * step);
        this.position = pos;

        // Carry the view along the sphere, then apply mouse look about the local up.
        const up = normalize(pos);
        const transport = cross(this._lastUp, up);
        const sinAngle = length(transport);
        if (sinAngle > 1e-15) this.forward = rotate(this.forward, scale(transport, 1 / sinAngle), Math.asin(Math.min(1, sinAngle)));
        this._lastUp = up;
        this.forward = rotate(this.forward, up, -this._look[0]);
        const limit = 89.5 * Math.PI / 180;
        const pitch = Math.max(-limit, Math.min(limit, Math.asin(Math.max(-1, Math.min(1, dot(this.forward, up)))) + this._look[1]));
        let horizontal = add(this.forward, up, -dot(this.forward, up));
        if (length(horizontal) < 1e-9) horizontal = cross(up, [1, 0, 0]);
        horizontal = normalize(horizontal);
        this.forward = normalize(add(scale(horizontal, Math.cos(pitch)), up, Math.sin(pitch)));
        this._look = [0, 0];
        this.right = normalize(cross(this.forward, up));
        this.up = cross(this.right, this.forward);

        // Rotation only (column-major); the shader subtracts the camera first.
        const r = this.right, u = this.up, b = scale(this.forward, -1);
        this.view.set([r[0], u[0], b[0], 0, r[1], u[1], b[1], 0, r[2], u[2], b[2], 0, 0, 0, 0, 1]);
        // Reverse-Z with an infinite far plane: depth = near / distance.
        const f = 1 / Math.tan(this.fovDeg * Math.PI / 360);
        this.projection.set([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, this.near, 0]);
    }

    /** float32 part of the position and the remainder, as production's camera/cameraLow uniforms. */
    splitPosition() {
        const hi = this.position.map(Math.fround);
        return { hi, low: this.position.map((v, i) => v - hi[i]) };
    }

    dispose() { this.events.abort(); }
}
