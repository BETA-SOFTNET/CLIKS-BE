const crypto = require('crypto');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

let cachedClient = null;

function isS3Configured() {
    return (
        process.env.NODE_ENV === 'production' &&
        Boolean(
            process.env.AWS_S3_BUCKET &&
            process.env.AWS_ACCESS_KEY_ID &&
            process.env.AWS_SECRET_ACCESS_KEY
        )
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

module.exports = {
    isS3Configured,
    uploadBufferToS3,
    uploadImageValueToS3
};
