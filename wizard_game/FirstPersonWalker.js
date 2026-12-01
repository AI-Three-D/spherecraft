// First person on foot (F): the camera at eye height over the ground, walking the sphere's surface. WASD walk, Shift
// runs, the mouse looks (click the view to capture it, Esc releases it), F again back to the free camera.
// The ground comes from the terrain's own height function (the water service's sampler, as the forest tour's teleport
// takes it), asked a few times a second without waiting: the eye eases onto each answer.

const EYE_M = 1.7;
const WALK_MS = 1.6;
const RUN_MS = 4.5;
const LOOK_RAD_PER_PX = 0.0025;
const PITCH_LIMIT = 85 * Math.PI / 180;

const unit = v => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export class FirstPersonWalker {
    /** engine: the game engine (camera, planetConfig, waterService, canvas). */
    constructor(engine) {
        this.engine = engine;
        this.active = false;
        this._dir = null;       // unit direction from the planet's centre
        this._north = null;     // a tangent kept along as the walker moves (parallel transport)
        this._yaw = 0;          // from _north toward east, radians
        this._pitch = 0;
        this._ground = null;    // metres over the radius, eased
        this._target = null;    // the last answer of the height function
        this._asking = false;
        this._onClick = () => {
            if (this.active && engine.cameraMode === 'firstPerson' && document.pointerLockElement !== engine.canvas) engine.canvas.requestPointerLock?.();
        };
    }

    /** Starts at the ground under the camera, looking as the camera looks (level). */
    enter() {
        const { camera, planetConfig } = this.engine;
        const o = planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        const p = [camera.position.x - o.x, camera.position.y - o.y, camera.position.z - o.z];
        this._dir = unit(p);
        const pole = Math.abs(this._dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
        const east = unit(cross(pole, this._dir));
        this._north = cross(this._dir, east);
        const look = [camera.target.x - camera.position.x, camera.target.y - camera.position.y, camera.target.z - camera.position.z];
        this._yaw = Math.atan2(dot(look, east), dot(look, this._north));
        this._pitch = 0;
        this._ground = null;
        this._target = null;
        this.active = true;
        this.engine.canvas.addEventListener('click', this._onClick);
        this._ask();
    }

    exit() {
        this.active = false;
        this.engine.canvas.removeEventListener('click', this._onClick);
        if (document.pointerLockElement === this.engine.canvas) document.exitPointerLock?.();
    }

    _ask() {
        if (this._asking) return;
        const sampler = this.engine.waterService?._sampler;
        const sample = sampler?.sampleDirsCarved ?? sampler?.sampleDirsNatural;
        if (!sample) return;
        this._asking = true;
        const d = this._dir;
        Promise.resolve(sample.call(sampler, new Float32Array([d[0], d[1], d[2], 0])))
            .then(h => { if (Number.isFinite(h?.[0])) this._target = h[0]; })
            .catch(() => {})
            .finally(() => { this._asking = false; });
    }

    update(dt, keys, mouseDelta) {
        if (!this.active) return;
        const locked = document.pointerLockElement === this.engine.canvas;
        // Looking: the captured mouse, or a left drag when it is not captured.
        if (locked || this.engine.inputManager?.isLeftDragging?.()) {
            this._yaw += mouseDelta.x * LOOK_RAD_PER_PX;
            this._pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, this._pitch - mouseDelta.y * LOOK_RAD_PER_PX));
        }
        const up = this._dir;
        const east = cross(this._north, up);
        const fwd = [0, 1, 2].map(i => this._north[i] * Math.cos(this._yaw) + east[i] * Math.sin(this._yaw));
        const right = cross(fwd, up);
        let f = 0, r = 0;
        if (keys['w'] || keys['W'] || keys['ArrowUp']) f += 1;
        if (keys['s'] || keys['S'] || keys['ArrowDown']) f -= 1;
        if (keys['d'] || keys['D']) r += 1;
        if (keys['a'] || keys['A']) r -= 1;
        const R = this.engine.planetConfig.radius;
        if (f || r) {
            const speed = (keys['Shift'] ? RUN_MS : WALK_MS) * Math.min(dt, 0.1) / Math.hypot(f, r);
            const step = [0, 1, 2].map(i => (fwd[i] * f + right[i] * r) * speed);
            const next = unit([0, 1, 2].map(i => up[i] * R + step[i]));
            // Carry the north tangent along (it stays a tangent, so the heading does not drift).
            const n = this._north;
            this._north = unit([0, 1, 2].map(i => n[i] - next[i] * dot(n, next)));
            this._dir = next;
        }
        this._ask();
        if (this._target != null) {
            this._ground = this._ground == null ? this._target : this._ground + (this._target - this._ground) * Math.min(1, dt * 10);
        }
        // Until the ground under it is known, the camera stays where it was (it would stand at sea level).
        if (this._ground == null) return;
        const ground = this._ground;
        const o = this.engine.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        const d = this._dir, h = R + ground + EYE_M;
        const pos = [o.x + d[0] * h, o.y + d[1] * h, o.z + d[2] * h];
        const e2 = cross(this._north, d);
        const fwd2 = [0, 1, 2].map(i => this._north[i] * Math.cos(this._yaw) + e2[i] * Math.sin(this._yaw));
        const look = [0, 1, 2].map(i => fwd2[i] * Math.cos(this._pitch) + d[i] * Math.sin(this._pitch));
        const camera = this.engine.camera;
        camera.setPosition(pos[0], pos[1], pos[2]);
        camera.lookAt(pos[0] + look[0] * 10, pos[1] + look[1] * 10, pos[2] + look[2] * 10);
        camera.up = { x: d[0], y: d[1], z: d[2] };
    }
}
