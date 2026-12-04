import os from 'node:os';

const FILE_RESPONSE_HEADERS = [
    'X-File-Id',
    'X-File-Name',
    'X-File-Mime-Type',
    'X-File-Metadata',
    'X-File-Checksum-Sha256',
    'X-File-Size-Bytes',
    'Content-Disposition'
];

export const createCorsOptions = ({
    env = process.env,
    networkInterfaces = os.networkInterfaces()
} = {}) => {
    const configuredOrigins = String(env.ALLOWED_ORIGINS || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
    const allowedOrigins = new Set(configuredOrigins);

    if (allowedOrigins.size === 0) {
        const port = String(env.PORT || 3001);
        allowedOrigins.add('http://localhost:5173');
        allowedOrigins.add('http://127.0.0.1:5173');
        allowedOrigins.add(`http://localhost:${port}`);
        allowedOrigins.add(`http://127.0.0.1:${port}`);
        for (const addresses of Object.values(networkInterfaces)) {
            for (const address of addresses || []) {
                if (address.family === 'IPv4' && !address.internal) {
                    allowedOrigins.add(`http://${address.address}:${port}`);
                }
            }
        }
    }

    return {
        origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
        exposedHeaders: FILE_RESPONSE_HEADERS
    };
};
