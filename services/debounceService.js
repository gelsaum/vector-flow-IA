class DebounceService {
    constructor() {
        this.buffers = new Map();
        this.phoneLocks = new Map();
    }

    getDelayMs() {
        const val = Number(process.env.DEBOUNCE_MS);
        return Number.isFinite(val) && val >= 0 ? val : 3500;
    }

    runExclusive(phone, fn) {
        const previous = this.phoneLocks.get(phone) || Promise.resolve();
        const next = previous
            .catch(() => {})
            .then(() => fn());

        const cleanup = next.finally(() => {
            if (this.phoneLocks.get(phone) === cleanup) {
                this.phoneLocks.delete(phone);
            }
        });
        this.phoneLocks.set(phone, cleanup);
        return cleanup;
    }

    enqueue(phone, item, onFlush, { manualFlush = false } = {}) {
        if (!this.buffers.has(phone)) {
            this.buffers.set(phone, {
                texts: [],
                typedTexts: [],
                images: [],
                hasAudio: false,
                meta: {},
                onFlush,
                timer: null,
                resolvers: []
            });
        }

        const bucket = this.buffers.get(phone);
        if (item.text) {
            bucket.texts.push(item.text);
            bucket.typedTexts.push(item.text);
        }
        if (item.audioText) {
            bucket.texts.push(item.audioText);
            bucket.hasAudio = true;
        }
        if (item.image) bucket.images.push(item.image);
        const operationId = bucket.meta.operationId || item.meta?.operationId;
        bucket.meta = { ...bucket.meta, ...item.meta, operationId };
        bucket.onFlush = onFlush;

        if (bucket.timer) {
            clearTimeout(bucket.timer);
            bucket.timer = null;
        }

        return new Promise((resolve, reject) => {
            bucket.resolvers.push({ resolve, reject });
            if (!manualFlush) {
                bucket.timer = setTimeout(() => this.flush(phone), this.getDelayMs());
                bucket.timer.unref();
            }
        });
    }

    flush(phone) {
        const bucket = this.buffers.get(phone);
        if (!bucket) return;

        this.buffers.delete(phone);
        clearTimeout(bucket.timer);
        const payload = {
            phone,
            combinedText: bucket.texts.join('\n'),
            typedText: bucket.typedTexts.join('\n'),
            images: bucket.images,
            hasAudio: bucket.hasAudio,
            meta: bucket.meta
        };
        this.runExclusive(phone, () => bucket.onFlush(payload))
            .then(
                (result) => { for (const resolver of bucket.resolvers) resolver.resolve(result); },
                (error) => { for (const resolver of bucket.resolvers) resolver.reject(error); }
            );
    }

    clearAll() {
        for (const bucket of this.buffers.values()) {
            if (bucket.timer) clearTimeout(bucket.timer);
            for (const r of bucket.resolvers) {
                r.resolve(null);
            }
        }
        this.buffers.clear();
        this.phoneLocks.clear();
    }
}

module.exports = new DebounceService();
