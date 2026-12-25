import { randomUUID, randomBytes, createCipheriv } from 'node:crypto';

export function encryptionReady() {
    return /^[a-f0-9]{64}$/i.test(process.env.SESSION_ENCRYPTION_KEY || '');
}

export function protectSession(name, data) {
    if (!encryptionReady()) throw new Error('Session encryption is not configured');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(process.env.SESSION_ENCRYPTION_KEY, 'hex'), iv);
    cipher.setAAD(Buffer.from(name));
    const payload = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), payload.toString('base64')].join('.');
}

// Single-instance limits. Never accept a user-provided client IP directly.
export function limitRequests(max, windowMs = 60000) {
    const buckets = new Map();
    return (req, res, next) => {
        const now = Date.now();
        const ip = req.ip || 'unknown';
        let bucket = buckets.get(ip);
        if (!bucket || now >= bucket.until) {
            if (buckets.size >= 4096) {
                for (const [key, value] of buckets) if (value.until <= now) buckets.delete(key);
                if (buckets.size >= 4096) return res.status(429).json({error: 'Server busy. Try again later.'});
            }
            bucket = { hits: 0, until: now + windowMs };
            buckets.set(ip, bucket);
        }
        if (++bucket.hits > max) {
            res.set('Retry-After', String(Math.ceil((bucket.until - now) / 1000)));
            return res.status(429).json({error: 'Too many requests. Try again later.'});
        }
        next();
    };
}

export class Pairings extends Map {
    #jobs = new Map();
    begin(folderFor, cleanup, ttl = 300000) {
        const id = randomUUID();
        const folder = folderFor(id);
        const job = { folder, cleanup };
        this.#jobs.set(id, job);
        job.timer = setTimeout(() => this.delete(id), ttl);
        job.timer.unref();
        return { sessionId: id, sessionFolder: folder };
    }
    attach(id, stop) {
        const job = this.#jobs.get(id);
        if (job) job.stop = stop;
        else stop();
    }
    set(id, value) {
        if (this.#jobs.has(id)) super.set(id, value);
        return this;
    }
    delete(id) {
        const job = this.#jobs.get(id);
        this.#jobs.delete(id);
        if (job) {
            clearTimeout(job.timer);
            job.stop?.();
            job.cleanup(job.folder);
        }
        return super.delete(id);
    }
}
