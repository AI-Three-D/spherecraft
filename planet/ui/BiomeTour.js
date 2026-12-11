// A tour of the world's ecosystems, one at a time (ecology.json): places where its habitat holds, found from the
// ecology field (EcologyField.findHabitat), the player set down on the ground there in daylight. Until the forest
// system makes trees, the mock forest stands in for them (and for their floor: plants, surfaces, props); an ecosystem
// without trees (a marsh, a desert) is drawn from its habitat alone.
//
// Places are found in two steps. The coarse tiles over the whole planet (depth 2, a texel some 1.6 km) give regions
// where the ecosystem's stands are the habitat's choice; once the player is there and the finer tiles about them are
// made, a texel well inside the habitat nearby is the place.

const PLACES = 6;
const APART_KM = 15;

export class BiomeTour {
    /** engine: the game engine. onStatus(text): what the tour is doing. */
    constructor(engine, onStatus = () => {}) {
        this.engine = engine;
        this.onStatus = onStatus;
        this.biome = 0;
        this._places = [];
        this._at = -1;
        this._busy = false;
    }

    get field() { return this.engine?.renderer?.quadtreeTerrainRenderer?._ecology ?? null; }

    /**
     * The registry's ecosystems: { id, open (no trees, or not a forest's: a marsh, a mire's few, a desert), stands
     * (numeric ids: its stands with trees, or all of an open one's) }.
     */
    get biomes() {
        return (this.field?.compiled?.ecosystems ?? []).map(e => {
            // (cover 1: the forest class; ecologyRegistry.js ECO_COVER_CLASSES.)
            const open = !e.stands.some(s => s.trees?.length) || e.cover !== 1;
            return { id: e.id, open, stands: new Set(e.stands.filter(s => open || s.trees?.length).map(s => s.numericId)) };
        }).filter(b => b.stands.size);
    }

    /** Chooses an ecosystem (by index into biomes) and goes to its first place. */
    async choose(index) {
        const biomes = this.biomes;
        if (!biomes.length) return this.onStatus('No ecosystems with trees in the registry (ecology.json).');
        this.biome = ((index % biomes.length) + biomes.length) % biomes.length;
        this._places = [];
        this._at = -1;
        return this.next();
    }

    async nextBiome() { return this.choose(this.biome + 1); }

    /** The next place of the chosen ecosystem. */
    async next() {
        if (this._busy) return;
        const field = this.field, biome = this.biomes[this.biome];
        if (!field || !biome) return this.onStatus('The ecology field is not ready.');
        this._busy = true;
        try {
            // The mock forest, from the habitat's own stands (not one stand forced everywhere).
            field.mockStand = null;
            field.mockForest = true;
            if (!this._places.length) {
                this.onStatus(`Looking for ${biome.id} over the planet…`);
                this._places = await this._findPlaces(biome);
                this._at = -1;
                if (!this._places.length) return this.onStatus(`No ${biome.id} found on this planet (its climate band may not occur).`);
            }
            this._at = (this._at + 1) % this._places.length;
            const place = this._places[this._at];
            const label = `${biome.id}, place ${this._at + 1} of ${this._places.length}`;
            this.onStatus(`${label}: going there (${place.km.toFixed(0)} km)…`);
            await this._goTo(place.dir);
            // Into the habitat's middle, from the finer tiles about the player once they are made.
            this.onStatus(`${label}: finding its middle…`);
            const inside = await this._refine(biome, place.dir);
            if (inside) await this._goTo(inside.dir);
            this.onStatus(`${label}${inside ? '' : ' (roughly: the finer tiles did not show its middle)'}. Time of day held in daylight (T resumes). P: next place, Shift+P: next biome.`);
        } catch (error) {
            this.onStatus(`Tour failed: ${error?.message ?? error}`);
        } finally {
            this._busy = false;
        }
    }

    _cameraDir() {
        const e = this.engine, c = e.camera.position, o = e.planetConfig.origin ?? { x: 0, y: 0, z: 0 };
        const v = [c.x - o.x, c.y - o.y, c.z - o.z], l = Math.hypot(...v) || 1;
        return v.map(x => x / l);
    }

    _km(a, b) {
        return Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * this.engine.planetConfig.radius / 1000;
    }

    // Distinct regions: the best texels first (a forest's by its suitability, an open ecosystem's by how much of it lies
    // about them), each at least APART_KM from those kept; then the nearest first.
    async _findPlaces(biome) {
        const found = await this.field.findHabitat(biome.stands, { which: t => t.depth === 2, minSuitability: biome.open ? 0 : 0.5, maxLayers: 128 });
        if (biome.open) {
            for (const f of found) f.around = found.reduce((n, o) => n + (this._km(f.dir, o.dir) < 5 ? 1 : 0), 0);
            found.sort((a, b) => b.around - a.around);
        } else {
            found.sort((a, b) => b.suitability - a.suitability);
        }
        const kept = [];
        for (const f of found) {
            if (kept.some(k => this._km(k.dir, f.dir) < APART_KM)) continue;
            kept.push(f);
            if (kept.length >= PLACES) break;
        }
        const here = this._cameraDir();
        return kept.map(k => ({ ...k, km: this._km(here, k.dir) })).sort((a, b) => a.km - b.km);
    }

    // A texel of the finer tiles about the place (depths 7 to 11, a texel some 5-80 m) well inside it: its stands the
    // habitat's choice (a forest's canopy closed there: the realized cover, the mock forest's or the forest's), with the
    // most such texels about it; of those, the nearest. Waits up to 15 s for the tiles to be made.
    async _refine(biome, dir) {
        const end = performance.now() + 15000;
        while (performance.now() < end) {
            await new Promise(r => setTimeout(r, 1000));
            // Only tiles whose river and lake beds are made: before, a lake's bed reads as forest.
            const near = await this.field.findHabitat(biome.stands, { which: t => t.depth >= 7 && t.depth <= 11, minSuitability: biome.open ? 0 : 0.5, maxLayers: 384, withBeds: true });
            const forest = near.filter(f => (biome.open || f.cover > 0.45) && this._km(f.dir, dir) < 5);
            if (forest.length < 8) continue;
            // How much forest lies within 80 m of each (a sample of the rest, for speed).
            const sample = forest.length > 600 ? forest.filter((_, i) => i % Math.ceil(forest.length / 600) === 0) : forest;
            for (const f of sample) f.around = sample.reduce((n, o) => n + (this._km(f.dir, o.dir) < 0.08 ? 1 : 0), 0);
            const most = Math.max(...sample.map(f => f.around));
            const inside = sample.filter(f => f.around >= 0.8 * most);
            inside.sort((a, b) => this._km(a.dir, dir) - this._km(b.dir, dir));
            return inside[0];
        }
        return null;
    }

    async _goTo(dir) {
        await this.engine.teleportToDirection(dir, { height: 3 });
        this.engine.holdDaylightAt(dir, 0.6);
    }
}
