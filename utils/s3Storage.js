const crypto = require('crypto');
const { S3Client, PutObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');

let cachedClient = null;

function isS3Configured() {
    return Boolean(
        process.env.AWS_S3_BUCKET &&
        process.env.AWS_ACCESS_KEY_ID &&
        process.env.AWS_SECRET_ACCESS_KEY
    );
}

function getS3Client() {
    if (!cachedClient) {
        const clientConfig = {
            region: process.env.AWS_REGION || 'ap-south-1',
            credentials: {
                accessKeyId: process.env.AWS_ACCESS_KEY_ID,
                secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
            }
        };
        if (process.env.AWS_S3_ENDPOINT) {
            clientConfig.endpoint = process.env.AWS_S3_ENDPOINT;
        }
        if (String(process.env.AWS_S3_FORCE_PATH_STYLE || '').toLowerCase() === 'true') {
            clientConfig.forcePathStyle = true;
        }
        cachedClient = new S3Client(clientConfig);
    }
    return cachedClient;
}

function buildPublicUrl(key) {
    const bucket = process.env.AWS_S3_BUCKET;
    const customBase = process.env.AWS_S3_PUBLIC_URL ? String(process.env.AWS_S3_PUBLIC_URL).replace(/\/+$/, '') : '';
    if (customBase) {
        const cleanKey = String(key || '').replace(/^\/+/, '');
        if (bucket && customBase.endsWith(`/${bucket}`) && !cleanKey.startsWith(`${bucket}/`)) {
            return `${customBase}/${bucket}/${cleanKey}`;
        }
        return `${customBase}/${cleanKey}`;
    }
    const region = process.env.AWS_REGION || 'ap-south-1';
    return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
}

async function uploadBufferToS3({ buffer, contentType = 'image/png', keyPrefix = 'products', ext = 'png' }) {
    if (!isS3Configured()) {
        throw new Error('AWS S3 is not configured');
    }
    const bucket = process.env.AWS_S3_BUCKET;
    const safeExt = String(ext || 'png').replace(/[^a-zA-Z0-9]/g, '') || 'png';
    const key = `${keyPrefix}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${safeExt}`;

    const client = getS3Client();
    await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: buffer,
        ContentType: contentType
    }));

    return buildPublicUrl(key);
}

/**
 * Uploads a base64 data URL image to S3 when S3 is configured (e.g. production).
 * Returns the original value if S3 is not configured or if it's already an HTTP(S) URL.
 */
async function uploadImageValueToS3(imageValue, { userId = 'common', folder = 'products' } = {}) {
    if (!imageValue || typeof imageValue !== 'string') return imageValue;
    const trimmed = imageValue.trim();
    if (!trimmed) return null;

    // Already an external/S3 URL
    if (/^https?:\/\//i.test(trimmed)) return trimmed;

    // Only upload to S3 when configured
    if (!isS3Configured()) {
        return trimmed;
    }

    const dataUrlMatch = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i);
    if (!dataUrlMatch) {
        return trimmed;
    }

    const mimeType = dataUrlMatch[1].toLowerCase();
    const base64Data = dataUrlMatch[2];
    const extMap = {
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/svg+xml': 'svg'
    };
    const ext = extMap[mimeType] || 'png';
    const buffer = Buffer.from(base64Data, 'base64');

    return uploadBufferToS3({
        buffer,
        contentType: mimeType,
        keyPrefix: `${folder}/${String(userId).replace(/[^a-zA-Z0-9_-]/g, '') || 'common'}`,
        ext
    });
}

async function uploadBase64FileToS3({ fileData, fileName = 'file.bin', contentType, userId = 'common', folder = 'uploads' }) {
    if (!isS3Configured() || !fileData || typeof fileData !== 'string') {
        return null;
    }
    const trimmed = fileData.trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;

    let detectedMime = contentType || '';
    let base64Payload = trimmed;
    const dataUrlMatch = trimmed.match(/^data:([^;]+);base64,(.+)$/i);
    if (dataUrlMatch) {
        if (!detectedMime) detectedMime = dataUrlMatch[1].toLowerCase();
        base64Payload = dataUrlMatch[2];
    }

    const extFromName = String(fileName || '').split('.').pop()?.toLowerCase() || '';
    const mimeExtMap = {
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/svg+xml': 'svg',
        'application/pdf': 'pdf',
        'text/csv': 'csv'
    };
    const ext = extFromName && extFromName.length <= 6 ? extFromName : (mimeExtMap[detectedMime] || 'bin');
    const finalMime = detectedMime || (ext === 'pdf' ? 'application/pdf' : ext === 'jpg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : 'application/octet-stream');
    const buffer = Buffer.from(base64Payload, 'base64');
    const safeUser = String(userId).replace(/[^a-zA-Z0-9_-]/g, '') || 'common';

    return uploadBufferToS3({
        buffer,
        contentType: finalMime,
        keyPrefix: `${folder}/${safeUser}`,
        ext
    });
}

const S3_MODULE_FOLDERS = [
    { prefix: 'products', label: 'Products' },
    { prefix: 'avatars', label: 'Profile' },
    { prefix: 'branding', label: 'Branding' },
    { prefix: 'expenses', label: 'Expenses' },
    { prefix: 'split-expenses', label: 'Split & Collect' },
    { prefix: 'people-records', label: 'People' },
    { prefix: 'ca-docs', label: 'Audit & Tax (FIN-PRO)' },
    { prefix: 'meetups', label: 'Meetups' },
    { prefix: 'storage', label: 'Storage' },
    { prefix: 'uploads', label: 'Uploads' }
];

async function getS3StorageUsageForUser(userId) {
    if (!isS3Configured() || !userId) {
        return { enabled: false, totalBytes: 0, fileCount: 0, moduleBreakdown: {}, files: [] };
    }
    const safeUser = String(userId).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeUser) {
        return { enabled: true, totalBytes: 0, fileCount: 0, moduleBreakdown: {}, files: [] };
    }

    const client = getS3Client();
    const bucket = process.env.AWS_S3_BUCKET;
    let totalBytes = 0;
    let fileCount = 0;
    const moduleBreakdown = {};
    const files = [];

    for (const folder of S3_MODULE_FOLDERS) {
        const prefix = `${folder.prefix}/${safeUser}/`;
        let continuationToken = undefined;
        try {
            do {
                const resp = await client.send(new ListObjectsV2Command({
                    Bucket: bucket,
                    Prefix: prefix,
                    ContinuationToken: continuationToken
                }));
                const contents = Array.isArray(resp?.Contents) ? resp.Contents : [];
                for (const obj of contents) {
                    const size = Number(obj.Size) || 0;
                    totalBytes += size;
                    fileCount += 1;
                    moduleBreakdown[folder.label] = (moduleBreakdown[folder.label] || 0) + size;
                    files.push({
                        file_name: String(obj.Key || '').split('/').pop() || obj.Key,
                        file_size: size,
                        storage_path: buildPublicUrl(obj.Key),
                        s3_key: obj.Key,
                        module: folder.label,
                        created_at: obj.LastModified ? new Date(obj.LastModified).toISOString() : null
                    });
                }
                continuationToken = resp?.IsTruncated ? resp.NextContinuationToken : undefined;
            } while (continuationToken);
        } catch (err) {
            console.warn(`[s3Storage] ListObjectsV2 failed for prefix ${prefix}:`, err?.message || err);
        }
    }

    return { enabled: true, totalBytes, fileCount, moduleBreakdown, files };
}

module.exports = {
    isS3Configured,
    uploadBufferToS3,
    uploadImageValueToS3,
    uploadBase64FileToS3,
    getS3StorageUsageForUser
};
