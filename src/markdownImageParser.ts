import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

// Configuration
const FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})/;
const SUPPORTED_IMAGE_EXTS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".svg",
    ".bmp",
    ".ico"
]);

// Function definitions
export interface ImageMatch {
    rawTarget: string;
    alt: string;
    range: vscode.Range;
    resolvedFilePath: string | null;
    remoteUrl: string | null;
}

function isEscaped(line: string, index: number): boolean {
    let slashCount = 0;
    let cursor = index - 1;
    while (cursor >= 0 && line[cursor] === "\\") {
        slashCount++;
        cursor--;
    }
    return slashCount % 2 === 1;
}

function stripInlineCodeSpans(lineText: string): string {
    const chars = lineText.split("");
    const len = lineText.length;
    let i = 0;

    while (i < len) {
        if (lineText[i] === "`" && !isEscaped(lineText, i)) {
            let tickCount = 1;
            while (i + tickCount < len && lineText[i + tickCount] === "`") {
                tickCount++;
            }
            const closer = "`".repeat(tickCount);
            const closeIdx = lineText.indexOf(closer, i + tickCount);
            const endIdx = closeIdx === -1 ? i + tickCount : closeIdx + tickCount;
            for (let k = i; k < endIdx; k++) {
                chars[k] = " ";
            }
            i = endIdx;
            continue;
        }
        i++;
    }

    return chars.join("");
}

function normalizeImageTarget(raw: string): string {
    let target = raw.trim();
    if (target.startsWith("<") && target.endsWith(">")) {
        target = target.slice(1, -1).trim();
    } else {
        // Strip optional Markdown title: ![alt](path "title")
        const titleMatch = /^([^\s]+)\s+["'(]/.exec(target);
        if (titleMatch) {
            target = titleMatch[1];
        }
    }
    // Strip query string or fragment for local file checks later.
    return target;
}

function resolveLocalImagePath(document: vscode.TextDocument, target: string): string | null {
    if (!target || /^https?:\/\//i.test(target) || /^data:/i.test(target)) {
        return null;
    }

    const cleanTarget = target.split(/[?#]/)[0];
    if (!cleanTarget) {
        return null;
    }

    const candidates: string[] = [];
    const pushCandidate = (candidatePath: string) => {
        if (!candidates.includes(candidatePath)) {
            candidates.push(candidatePath);
        }
    };

    const tryDecoded = (() => {
        try {
            return decodeURIComponent(cleanTarget);
        } catch {
            return cleanTarget;
        }
    })();

    const rawVariants = tryDecoded === cleanTarget ? [cleanTarget] : [cleanTarget, tryDecoded];
    const docDir = document.uri.scheme === "file" ? path.dirname(document.uri.fsPath) : null;
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ?? null;

    for (const variant of rawVariants) {
        if (/^file:\/\//i.test(variant)) {
            try {
                pushCandidate(vscode.Uri.parse(variant).fsPath);
            } catch {
                // Ignore malformed file URI.
            }
            continue;
        }

        if (path.isAbsolute(variant)) {
            pushCandidate(variant);
            if (workspaceFolder && variant.startsWith("/")) {
                pushCandidate(path.join(workspaceFolder, variant.slice(1)));
            }
            continue;
        }

        if (docDir) {
            pushCandidate(path.resolve(docDir, variant));
        }
        if (workspaceFolder) {
            pushCandidate(path.resolve(workspaceFolder, variant));
        }
    }

    for (const candidate of candidates) {
        const ext = path.extname(candidate).toLowerCase();
        if (!SUPPORTED_IMAGE_EXTS.has(ext)) {
            continue;
        }
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Ignore inaccessible paths.
        }
    }

    return null;
}

function scanImagesOnLine(
    document: vscode.TextDocument,
    lineText: string,
    lineIndex: number,
    results: ImageMatch[]
): void {
    const maskedLine = stripInlineCodeSpans(lineText);

    // Markdown syntax: ![alt](target)
    const mdImageRegex = /!\[([^\]]*)\]\(([^)\r\n]+)\)/g;
    let mdMatch: RegExpExecArray | null;
    while ((mdMatch = mdImageRegex.exec(maskedLine)) !== null) {
        const start = mdMatch.index;
        if (isEscaped(lineText, start)) {
            continue;
        }
        const alt = mdMatch[1];
        const normalized = normalizeImageTarget(mdMatch[2]);
        if (!normalized) {
            continue;
        }
        const isRemote = /^https?:\/\//i.test(normalized);
        const resolvedFilePath = isRemote ? null : resolveLocalImagePath(document, normalized);
        if (!isRemote && !resolvedFilePath) {
            continue;
        }
        results.push({
            rawTarget: normalized,
            alt,
            range: new vscode.Range(lineIndex, start, lineIndex, start + mdMatch[0].length),
            resolvedFilePath,
            remoteUrl: isRemote ? normalized : null
        });
    }

    // HTML syntax: <img ... src="..." ...>
    const htmlImgRegex = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
    let htmlMatch: RegExpExecArray | null;
    while ((htmlMatch = htmlImgRegex.exec(maskedLine)) !== null) {
        const start = htmlMatch.index;
        const normalized = normalizeImageTarget(htmlMatch[1] ?? htmlMatch[2] ?? "");
        if (!normalized) {
            continue;
        }
        const isRemote = /^https?:\/\//i.test(normalized);
        const resolvedFilePath = isRemote ? null : resolveLocalImagePath(document, normalized);
        if (!isRemote && !resolvedFilePath) {
            continue;
        }
        results.push({
            rawTarget: normalized,
            alt: "",
            range: new vscode.Range(lineIndex, start, lineIndex, start + htmlMatch[0].length),
            resolvedFilePath,
            remoteUrl: isRemote ? normalized : null
        });
    }
}

export interface ImageDimensions {
    width: number;
    height: number;
}

function readPngDimensions(buf: Buffer): ImageDimensions | null {
    if (buf.length < 24) {
        return null;
    }
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
        return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
}

function readGifDimensions(buf: Buffer): ImageDimensions | null {
    if (buf.length < 10) {
        return null;
    }
    const header = buf.toString("ascii", 0, 6);
    if (header !== "GIF87a" && header !== "GIF89a") {
        return null;
    }
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(buf: Buffer): ImageDimensions | null {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
        return null;
    }
    let offset = 2;
    while (offset + 2 < buf.length) {
        if (buf[offset] !== 0xff) {
            offset++;
            continue;
        }
        // Skip consecutive 0xFF fill bytes allowed by the JPEG spec.
        while (offset < buf.length && buf[offset] === 0xff) {
            offset++;
        }
        if (offset >= buf.length) {
            break;
        }
        const marker = buf[offset];
        offset++;
        if (marker === 0xd9 || marker === 0xda) {
            break;
        }
        // Standalone markers without a length field (RST0..RST7, SOI, TEM).
        if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) {
            continue;
        }
        if (offset + 2 > buf.length) {
            break;
        }
        const segmentLen = buf.readUInt16BE(offset);
        if (segmentLen < 2) {
            break;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        const isSof =
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 <= buf.length) {
            const height = buf.readUInt16BE(offset + 3);
            const width = buf.readUInt16BE(offset + 5);
            return width > 0 && height > 0 ? { width, height } : null;
        }
        offset += segmentLen;
    }
    return null;
}

function readWebpDimensions(buf: Buffer): ImageDimensions | null {
    if (buf.length < 30) {
        return null;
    }
    if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
        return null;
    }
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
        const width = 1 + buf.readUIntLE(24, 3);
        const height = 1 + buf.readUIntLE(27, 3);
        return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8 " && buf.length >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L" && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
}

function readSvgDimensions(buf: Buffer): ImageDimensions | null {
    const text = buf.toString("utf8", 0, Math.min(buf.length, 4096));
    const svgTag = /<svg\b[^>]*>/i.exec(text)?.[0];
    if (!svgTag) {
        return null;
    }
    const wMatch = /\bwidth\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(svgTag);
    const hMatch = /\bheight\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(svgTag);
    if (wMatch && hMatch) {
        const width = Number.parseFloat(wMatch[1]);
        const height = Number.parseFloat(hMatch[1]);
        if (width > 0 && height > 0) {
            return { width: Math.round(width), height: Math.round(height) };
        }
    }
    const vbMatch = /\bviewBox\s*=\s*["'][\d.\s+-]+?([\d.]+)\s+([\d.]+)["']/i.exec(svgTag);
    if (vbMatch) {
        const width = Number.parseFloat(vbMatch[1]);
        const height = Number.parseFloat(vbMatch[2]);
        if (width > 0 && height > 0) {
            return { width: Math.round(width), height: Math.round(height) };
        }
    }
    return null;
}

export function readLocalImageDimensions(filePath: string): ImageDimensions | null {
    try {
        const ext = path.extname(filePath).toLowerCase();
        const fd = fs.openSync(filePath, "r");
        try {
            const readSize = ext === ".jpg" || ext === ".jpeg" ? 65536 : 4096;
            const buf = Buffer.alloc(readSize);
            const bytesRead = fs.readSync(fd, buf, 0, readSize, 0);
            const slice = buf.subarray(0, bytesRead);

            if (ext === ".png") return readPngDimensions(slice);
            if (ext === ".gif") return readGifDimensions(slice);
            if (ext === ".jpg" || ext === ".jpeg") return readJpegDimensions(slice);
            if (ext === ".webp") return readWebpDimensions(slice);
            if (ext === ".svg") return readSvgDimensions(slice);
            return null;
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return null;
    }
}

export function parseMarkdownImages(document: vscode.TextDocument): ImageMatch[] {
    const results: ImageMatch[] = [];
    const lineCount = document.lineCount;

    let inCodeFence = false;
    let fenceChar = "";
    let fenceLen = 0;

    for (let lineIndex = 0; lineIndex < lineCount; lineIndex++) {
        const lineText = document.lineAt(lineIndex).text;

        const fenceMatch = FENCE_PATTERN.exec(lineText);
        if (fenceMatch) {
            const marker = fenceMatch[2];
            if (!inCodeFence) {
                inCodeFence = true;
                fenceChar = marker[0];
                fenceLen = marker.length;
                continue;
            }
            if (marker[0] === fenceChar && marker.length >= fenceLen && lineText.trim() === marker) {
                inCodeFence = false;
                fenceChar = "";
                fenceLen = 0;
                continue;
            }
        }

        if (inCodeFence) {
            continue;
        }

        scanImagesOnLine(document, lineText, lineIndex, results);
    }

    return results;
}
