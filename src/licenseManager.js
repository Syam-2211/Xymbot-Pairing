import { randomInt } from 'node:crypto';
import mongoose from 'mongoose';

const licenseSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    durationDays: { type: Number, default: 30 },
    expiresAt: Date,
    isActivated: { type: Boolean, default: false },
    boundSession: { type: String, default: null }
}, { timestamps: true });

const License = mongoose.models.License || mongoose.model('License', licenseSchema);

export function generateRandomKey() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let segment = () => Array.from({ length: 4 }, () => chars[randomInt(chars.length)]).join('');
    return `XYM-${segment()}-${segment()}-${segment()}`;
}

export async function verifyLicense(key, sessionId) {
    try {
        let license = await License.findOne({ key });
        if (!license) {
            return { valid: false, message: 'Invalid license key.' };
        }

        const validNow = doc => doc && (!doc.expiresAt || doc.expiresAt > new Date());
        if (!validNow(license)) return { valid: false, message: 'License expired.' };
        // A portal lookup must never consume or bind a key.
        if (!sessionId) return { valid: true, message: license.isActivated ? 'Active' : 'Ready to activate', expiresAt: license.expiresAt };
        if (!/^[a-f0-9]{32}$/.test(sessionId)) return { valid: false, message: 'Invalid session identity.' };
        if (!license.isActivated) {
            const expiresAt = new Date(Date.now() + license.durationDays * 86400000);
            const claimed = await License.findOneAndUpdate(
                { _id: license._id, isActivated: false },
                { $set: { isActivated: true, boundSession: sessionId, expiresAt } },
                { new: true }
            );
            license = claimed || await License.findById(license._id);
        }
        if (!validNow(license) || license.boundSession !== sessionId) {
            return { valid: false, message: 'License unavailable for this session. Contact the administrator.' };
        }
        return { valid: true, message: 'License verified successfully.', expiresAt: license.expiresAt };
    } catch (err) {
        console.error('License Verification Error:', err);
        return { valid: false, message: 'Database error verifying license.' };
    }
}

export async function clientGenerateKey() {
    const newKey = generateRandomKey();
    await License.create({ key: newKey, durationDays: 30, isActivated: false });
    return newKey;
}
