import { requestScopedAccessToken } from './scopedAccessToken';

export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENT_COUNT = 10;

type WsUploadKind = 'image' | 'attachment';
type WsUploadSource = 'paste' | 'picker' | 'attachment';

interface WsUploadedFile {
    url: string;
    accessToken?: string;
    filename: string;
    size: number;
    mimetype?: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function toServerUploadPath(url: string): string {
    const clean = url.split('?')[0].replace(/^\/+/, '');
    if (clean.startsWith('api/uploads/')) return clean.slice(4);
    if (clean.startsWith('uploads/')) return clean;
    const idx = clean.indexOf('uploads/');
    return idx >= 0 ? clean.slice(idx) : clean;
}

function readAsArrayBuffer(file: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = reader.result;
            if (result instanceof ArrayBuffer) {
                resolve(result);
                return;
            }
            reject(new Error('Failed to read file as ArrayBuffer'));
        };
        reader.onerror = () => reject(new Error('File read error'));
        reader.onabort = () => reject(new Error('File read aborted'));
        reader.readAsArrayBuffer(file);
    });
}

async function toMemoryUpload(file: File): Promise<{ file: File; bytes: ArrayBuffer }> {
    const bytes = typeof file.arrayBuffer === 'function'
        ? await file.arrayBuffer()
        : await readAsArrayBuffer(file);
    const name = file.name || 'file';
    const type = file.type || 'application/octet-stream';
    const copy = new File([bytes], name, {
        type,
        lastModified: file.lastModified || Date.now(),
    });
    return { file: copy, bytes };
}

export async function maybeCompressPickedImage(
    file: File,
    options?: { checkDimensions?: boolean; allowLargerOutput?: boolean },
): Promise<File> {
    if (!file || !file.type.startsWith('image/') || file.type === 'image/gif') return file;
    const MAX_DIM = 1600;
    const THRESHOLD_BYTES = 1.5 * 1024 * 1024;
    if (!options?.checkDimensions && file.size <= THRESHOLD_BYTES) return file;

    let objectUrl: string | null = null;
    try {
        objectUrl = URL.createObjectURL(file);
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('图片解码失败'));
            el.src = objectUrl!;
        });

        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) return file;

        if (file.size <= THRESHOLD_BYTES && Math.max(width, height) <= MAX_DIM) {
            return file;
        }

        const scale = Math.min(1, MAX_DIM / Math.max(width, height));
        const targetW = Math.max(1, Math.round(width * scale));
        const targetH = Math.max(1, Math.round(height * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return file;
        ctx.drawImage(img, 0, 0, targetW, targetH);

        const blob = await new Promise<Blob | null>(resolve =>
            canvas.toBlob(resolve, 'image/jpeg', 0.85),
        );
        if (!blob) return file;
        if (!options?.allowLargerOutput && blob.size >= file.size) return file;

        const baseName = file.name.replace(/\.[^/.]+$/, '') || 'image';
        return new File([blob], `${baseName}.jpg`, {
            type: 'image/jpeg',
            lastModified: Date.now(),
        });
    } catch {
        return file;
    } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
}

export async function wsUploadFile(args: {
    kind: WsUploadKind;
    file: File;
    source: WsUploadSource;
    uploadId: string;
}): Promise<WsUploadedFile> {
    const token = localStorage.getItem('token');
    if (!token) throw new Error('未授权，请先登录');

    const { file: uploadFile, bytes } = await toMemoryUpload(args.file);
    const uploadAccessToken = await requestScopedAccessToken('upload_ws');

    const wsProto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = `${wsProto}://${window.location.host}/api/ws/upload?access_token=${encodeURIComponent(uploadAccessToken)}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    const CONNECT_TIMEOUT_MS = 10_000;
    const READY_TIMEOUT_MS = 10_000;
    const COMPLETE_TIMEOUT_MS = 2 * 60_000;
    const CHUNK_SIZE = 64 * 1024;
    const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

    return new Promise((resolve, reject) => {
        let settled = false;
        let startedSending = false;

        let connectTimer: ReturnType<typeof window.setTimeout> | null = null;
        let readyTimer: ReturnType<typeof window.setTimeout> | null = null;
        let completeTimer: ReturnType<typeof window.setTimeout> | null = null;

        const cleanupTimers = () => {
            if (connectTimer) window.clearTimeout(connectTimer);
            if (readyTimer) window.clearTimeout(readyTimer);
            if (completeTimer) window.clearTimeout(completeTimer);
            connectTimer = null;
            readyTimer = null;
            completeTimer = null;
        };

        const fail = (message: string) => {
            if (settled) return;
            settled = true;
            cleanupTimers();
            try { ws.close(); } catch { /* ignore */ }
            reject(new Error(message || '上传失败'));
        };

        const succeed = (file: WsUploadedFile) => {
            if (settled) return;
            settled = true;
            cleanupTimers();
            try { ws.close(1000); } catch { /* ignore */ }
            resolve(file);
        };

        connectTimer = window.setTimeout(() => fail('连接超时'), CONNECT_TIMEOUT_MS);

        const sendChunks = async () => {
            if (startedSending) return;
            startedSending = true;
            try {
                const totalBytes = bytes.byteLength;
                for (let offset = 0; offset < totalBytes; offset += CHUNK_SIZE) {
                    if (ws.readyState !== WebSocket.OPEN) {
                        throw new Error('连接已断开');
                    }
                    const end = Math.min(offset + CHUNK_SIZE, totalBytes);
                    ws.send(bytes.slice(offset, end));
                    while (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
                        await sleep(10);
                    }
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : '网络错误';
                fail(`上传失败：${msg}`);
            }
        };

        ws.onerror = () => fail('网络错误');
        ws.onclose = () => { if (!settled) fail('连接中断'); };

        ws.onopen = () => {
            if (connectTimer) window.clearTimeout(connectTimer);
            connectTimer = null;
            try {
                ws.send(JSON.stringify({
                    type: 'start',
                    uploadId: args.uploadId,
                    kind: args.kind,
                    filename: uploadFile.name || args.file.name || 'file',
                    size: uploadFile.size,
                    mime: uploadFile.type || 'application/octet-stream',
                    source: args.source,
                }));
            } catch (err) {
                const msg = err instanceof Error ? err.message : '网络错误';
                fail(`上传失败：${msg}`);
                return;
            }
            readyTimer = window.setTimeout(() => fail('上传初始化超时'), READY_TIMEOUT_MS);
        };

        ws.onmessage = (event) => {
            if (typeof event.data !== 'string') return;
            let msg: {
                type?: unknown;
                error?: unknown;
                file?: {
                    url?: unknown;
                    accessToken?: unknown;
                    filename?: unknown;
                    size?: unknown;
                    mimetype?: unknown;
                };
            } | null = null;
            try {
                msg = JSON.parse(event.data);
            } catch {
                msg = null;
            }
            if (!msg || typeof msg.type !== 'string') return;

            if (msg.type === 'ready') {
                if (readyTimer) window.clearTimeout(readyTimer);
                readyTimer = null;
                completeTimer = window.setTimeout(() => fail('上传超时'), COMPLETE_TIMEOUT_MS);
                void sendChunks();
                return;
            }
            if (msg.type === 'error') {
                fail(typeof msg.error === 'string' ? msg.error : '上传失败');
                return;
            }
            if (msg.type === 'complete') {
                const file = msg.file;
                if (!file || typeof file.url !== 'string') {
                    fail('上传失败：响应无效');
                    return;
                }
                succeed({
                    url: String(file.url),
                    accessToken: typeof file.accessToken === 'string' ? file.accessToken : undefined,
                    filename: String(file.filename || uploadFile.name || 'file'),
                    size: Number(file.size || uploadFile.size || 0),
                    mimetype: typeof file.mimetype === 'string' ? file.mimetype : uploadFile.type || undefined,
                });
            }
        };
    });
}
