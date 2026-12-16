export class RequestError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}
/** Stops chunked and multibyte requests before they exceed the byte budget. */
export async function readJsonBody(request: Request, maxBytes: number, deadline = Date.now() + 35000): Promise<unknown> {
    const declared = Number(request.headers.get("Content-Length"));
    if (Number.isFinite(declared) && declared > maxBytes)
        throw new RequestError(413, "Request body is too large.");
    const reader = request.body?.getReader();
    if (!reader)
        throw new RequestError(400, "Body must be JSON.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        for (;;) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                throw new RequestError(408, "Request timed out.");
            const result = await Promise.race([reader.read(), new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new RequestError(408, "Request timed out.")), remaining);
                })]).finally(() => { if (timer !== undefined)
                clearTimeout(timer); });
            if (result.done)
                break;
            size += result.value.byteLength;
            if (size > maxBytes)
                throw new RequestError(413, "Request body is too large.");
            chunks.push(result.value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        try {
            return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
        }
        catch {
            throw new RequestError(400, "Body must be JSON.");
        }
    }
    catch (error) {
        void reader.cancel().catch(() => { });
        throw error;
    }
    finally {
        reader.releaseLock();
    }
}
/**
 * Lazily decodes only the base64 needed for header checks. Image headers sit at
 * the front, and JPEG's end marker at the back, so a multi-megabyte capture is
 * normally validated after decoding a small prefix and its final two quads.
 */
class Base64Bytes {
    readonly length: number;
    private prefix: Uint8Array = new Uint8Array(0);
    private prefixChars = 0;
    private readonly tail: Uint8Array;
    private readonly tailStart: number;
    constructor(private readonly data: string) {
        const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
        this.length = data.length / 4 * 3 - padding;
        const tailChars = Math.min(8, data.length);
        this.tail = decode(data.slice(data.length - tailChars));
        this.tailStart = this.length - this.tail.length;
    }
    at(index: number): number | undefined {
        if (index < 0 || index >= this.length) return undefined;
        if (index < this.prefix.length) return this.prefix[index];
        if (index >= this.tailStart) return this.tail[index - this.tailStart];
        // Geometric growth keeps total decoding linear even when a JPEG has
        // large metadata segments before its frame header.
        const needed = Math.ceil((index + 1) / 3) * 4;
        const chars = Math.min(this.data.length, Math.max(needed, this.prefixChars * 2, INITIAL_PREFIX_CHARS));
        this.prefix = decode(this.data.slice(0, chars));
        this.prefixChars = chars;
        return this.prefix[index];
    }
    u16be(i: number): number { return ((this.at(i) ?? 0) << 8) | (this.at(i + 1) ?? 0); }
    u16le(i: number): number { return (this.at(i) ?? 0) | ((this.at(i + 1) ?? 0) << 8); }
    u32be(i: number): number { return ((this.u16be(i) << 16) >>> 0) + this.u16be(i + 2); }
    u32le(i: number): number { return this.u16le(i) + ((this.u16le(i + 2) << 16) >>> 0); }
    ascii(start: number, end: number): string {
        let out = "";
        for (let i = start; i < end; i++) {
            const byte = this.at(i);
            if (byte === undefined) return out;
            out += String.fromCharCode(byte);
        }
        return out;
    }
}
const INITIAL_PREFIX_CHARS = 64 * 1024;
function decode(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}
/** Header/type/pixel checks bound decoding; the provider still verifies compressed pixels. */
export function validImage(data: string, mediaType: string): boolean {
    // Padding may only end the string, which is what a full atob would enforce.
    if (!data.length || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
        return false;
    let b: Base64Bytes;
    try {
        b = new Base64Bytes(data);
        return checkHeader(b, mediaType);
    }
    catch {
        return false;
    }
}
function checkHeader(b: Base64Bytes, mediaType: string): boolean {
    const bounded = (w: number, h: number) => w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= 32000000;
    if (mediaType === "image/png")
        return b.length >= 33 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => b.at(i) === n)
            && b.u32be(8) === 13 && b.ascii(12, 16) === "IHDR" && bounded(b.u32be(16), b.u32be(20));
    if (mediaType === "image/jpeg") {
        if (b.length < 12 || b.at(0) !== 255 || b.at(1) !== 216 || b.at(b.length - 2) !== 255 || b.at(b.length - 1) !== 217)
            return false;
        let offset = 2;
        while (offset + 8 < b.length) {
            if (b.at(offset++) !== 255)
                return false;
            while (b.at(offset) === 255)
                offset++;
            const marker = b.at(offset++);
            if (marker === undefined || marker === 0xda || marker === 0xd9)
                return false;
            if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7))
                continue;
            if (offset + 2 > b.length)
                return false;
            const length = b.u16be(offset);
            if (length < 2 || offset + length > b.length)
                return false;
            if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker))
                return length >= 8 && bounded(b.u16be(offset + 5), b.u16be(offset + 3));
            offset += length;
        }
        return false;
    }
    if (mediaType === "image/webp") {
        if (b.length < 25 || b.ascii(0, 4) !== "RIFF" || b.ascii(8, 12) !== "WEBP" || b.u32le(4) + 8 !== b.length)
            return false;
        const kind = b.ascii(12, 16);
        const u24 = (i: number) => (b.at(i) ?? 0) + ((b.at(i + 1) ?? 0) << 8) + ((b.at(i + 2) ?? 0) << 16);
        if (kind === "VP8X" && b.length >= 30)
            return bounded(u24(24) + 1, u24(27) + 1);
        if (kind === "VP8 " && b.length >= 30 && b.at(23) === 0x9d && b.at(24) === 1 && b.at(25) === 0x2a)
            return bounded(b.u16le(26) & 0x3fff, b.u16le(28) & 0x3fff);
        if (kind === "VP8L" && b.at(20) === 0x2f) {
            const bits = b.u32le(21);
            return bounded((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
        }
    }
    return false;
}
