const db = require('../db/connection');

const getByteLengthFromData = (dataStr) => {
    if (!dataStr || typeof dataStr !== 'string') return 0;
    const base64 = dataStr.replace(/^data:[^;]+;base64,/, '');
    try {
        return Buffer.byteLength(base64, 'base64');
    } catch {
        return 0;
    }
};

const recordUserStorageFile = async ({
    userId,
    userEmail = null,
    fileName,
    fileType = 'application/octet-stream',
    fileSize = 0,
    storagePath,
    moduleName = 'General'
}) => {
    try {
        if (!userId || !storagePath) return;
        const sizeBytes = Math.max(0, Number(fileSize) || 0);
        if (sizeBytes <= 0) return;

        let resolvedEmail = userEmail;
        if (!resolvedEmail) {
            const u = await db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
            resolvedEmail = u?.email || `user_${userId}`;
        }

        const safeName = String(fileName || storagePath.split('/').pop() || 'file').slice(0, 255);
        await db.prepare(`
            INSERT INTO user_storage_files (user_id, user_email, file_name, file_type, file_size, storage_path, module)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(userId, String(resolvedEmail).toLowerCase(), safeName, String(fileType || 'application/octet-stream'), sizeBytes, String(storagePath), String(moduleName || 'General'));
    } catch (err) {
        console.warn('[StorageUsageHelper] Failed to record file usage:', err?.message || err);
    }
};

module.exports = {
    getByteLengthFromData,
    recordUserStorageFile
};
