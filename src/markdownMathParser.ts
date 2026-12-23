import * as vscode from "vscode";

// Configuration
const FENCE_PATTERN = /^(\s*)(`{3,}|~{3,})/;
const HEADING_PATTERN = /^#{1,6}\s/;

// Function definitions
export interface MathMatch {
    tex: string;
    display: boolean;
    range: vscode.Range;
    isSingleLine: boolean;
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

function isValidInlineTex(raw: string): boolean {
    if (!raw.length) {
        return false;
    }
    // Reject leading/trailing whitespace inside single-dollar delimiters (e.g. "$ 5 and $ 10").
    if (/^\s/.test(raw) || /\s$/.test(raw)) {
        return false;
    }
    // Reject bare currency amounts like "$100" or "$12.50".
    if (/^\d+(?:[.,]\d+)?$/.test(raw)) {
        return false;
    }
    return true;
}

function findIgnoredSingleDollarIndex(lineText: string, cursorChar: number | null): number {
    if (cursorChar === null) {
        return -1;
    }

    const singleDollarIndices: number[] = [];
    const len = lineText.length;
    let i = 0;

    while (i < len) {
        const ch = lineText[i];
        if (ch === "`" && !isEscaped(lineText, i)) {
            let tickCount = 1;
            while (i + tickCount < len && lineText[i + tickCount] === "`") {
                tickCount++;
            }
            const closer = "`".repeat(tickCount);
            const closeIdx = lineText.indexOf(closer, i + tickCount);
            i = closeIdx === -1 ? i + tickCount : closeIdx + tickCount;
            continue;
        }

        if (ch === "$" && !isEscaped(lineText, i)) {
            if (i + 1 < len && lineText[i + 1] === "$") {
                i += 2;
                continue;
            }
            singleDollarIndices.push(i);
        }
        i++;
    }

    if (singleDollarIndices.length % 2 === 0) {
        return -1;
    }

    // When the line has an odd number of single `$`, ignore the one closest to the active cursor
    // so typing a new `$` does not desynchronize existing formulas later on the same line.
    let bestIdx = singleDollarIndices[0];
    let bestDist = Math.abs(bestIdx - (cursorChar - 1));
    for (const idx of singleDollarIndices) {
        const dist = Math.abs(idx - (cursorChar - 1));
        if (dist < bestDist) {
            bestDist = dist;
            bestIdx = idx;
        }
    }
    return bestIdx;
}

function scanInlineSegmentsOnLine(
    lineText: string,
    lineIndex: number,
    results: MathMatch[],
    cursorChar: number | null
): void {
    const ignoredDollarIdx = findIgnoredSingleDollarIndex(lineText, cursorChar);
    let i = 0;
    const len = lineText.length;

    while (i < len) {
        const ch = lineText[i];

        // Skip inline code spans (`...` or ``...``).
        if (ch === "`" && !isEscaped(lineText, i)) {
            let tickCount = 1;
            while (i + tickCount < len && lineText[i + tickCount] === "`") {
                tickCount++;
            }
            const closer = "`".repeat(tickCount);
            const closeIdx = lineText.indexOf(closer, i + tickCount);
            if (closeIdx === -1) {
                i += tickCount;
            } else {
                i = closeIdx + tickCount;
            }
            continue;
        }

        if (ch === "$" && !isEscaped(lineText, i)) {
            // Single-line display math: $$...$$
            if (i + 1 < len && lineText[i + 1] === "$") {
                let closeIdx = i + 2;
                let found = -1;
                while (closeIdx < len - 1) {
                    if (
                        lineText[closeIdx] === "$" &&
                        lineText[closeIdx + 1] === "$" &&
                        !isEscaped(lineText, closeIdx)
                    ) {
                        found = closeIdx;
                        break;
                    }
                    closeIdx++;
                }
                if (found !== -1) {
                    const tex = lineText.slice(i + 2, found).trim();
                    if (tex.length > 0) {
                        results.push({
                            tex,
                            display: true,
                            range: new vscode.Range(lineIndex, i, lineIndex, found + 2),
                            isSingleLine: true
                        });
                    }
                    i = found + 2;
                    continue;
                }
                i += 2;
                continue;
            }

            if (i === ignoredDollarIdx) {
                i++;
                continue;
            }

            // Inline math: $...$
            let closeIdx = i + 1;
            let found = -1;
            while (closeIdx < len) {
                if (lineText[closeIdx] === "`" && !isEscaped(lineText, closeIdx)) {
                    break;
                }
                if (
                    closeIdx !== ignoredDollarIdx &&
                    lineText[closeIdx] === "$" &&
                    !isEscaped(lineText, closeIdx) &&
                    lineText[closeIdx + 1] !== "$"
                ) {
                    found = closeIdx;
                    break;
                }
                closeIdx++;
            }

            if (found !== -1) {
                const rawTex = lineText.slice(i + 1, found);
                if (isValidInlineTex(rawTex)) {
                    results.push({
                        tex: rawTex,
                        display: false,
                        range: new vscode.Range(lineIndex, i, lineIndex, found + 1),
                        isSingleLine: true
                    });
                    i = found + 1;
                    continue;
                }
            }
        }

        i++;
    }
}

function tryConsumeMultiLineBlockMath(
    document: vscode.TextDocument,
    startLine: number,
    openPos: number,
    restAfterOpen: string
): { match: MathMatch; endLine: number } | null {
    const blockLines: string[] = restAfterOpen.length > 0 ? [restAfterOpen] : [];
    const lineCount = document.lineCount;

    for (let lookahead = startLine + 1; lookahead < lineCount; lookahead++) {
        const nextLine = document.lineAt(lookahead).text;
        const trimmed = nextLine.trim();

        // Enforce Pandoc-style hard boundaries so an unclosed `$$` never swallows later blocks.
        if (trimmed === "" || HEADING_PATTERN.test(trimmed) || FENCE_PATTERN.test(nextLine)) {
            return null;
        }

        const closePos = nextLine.indexOf("$$");
        if (closePos !== -1 && !isEscaped(nextLine, closePos)) {
            const beforeClose = nextLine.slice(0, closePos);
            if (beforeClose.length > 0) {
                blockLines.push(beforeClose);
            }
            const tex = blockLines.join("\n").trim();
            if (tex.length === 0) {
                return null;
            }
            return {
                match: {
                    tex,
                    display: true,
                    range: new vscode.Range(startLine, openPos, lookahead, closePos + 2),
                    isSingleLine: false
                },
                endLine: lookahead
            };
        }

        blockLines.push(nextLine);
    }

    return null;
}

export function parseMarkdownMath(
    document: vscode.TextDocument,
    cursor?: vscode.Position
): MathMatch[] {
    const results: MathMatch[] = [];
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

        // Check for multi-line block math opening `$$` without a closing `$$` on the same line.
        const trimmed = lineText.trim();
        if (trimmed.startsWith("$$")) {
            const openPos = lineText.indexOf("$$");
            const restAfterOpen = lineText.slice(openPos + 2);
            const secondPos = restAfterOpen.indexOf("$$");
            if (secondPos === -1) {
                const blockResult = tryConsumeMultiLineBlockMath(document, lineIndex, openPos, restAfterOpen);
                if (blockResult) {
                    results.push(blockResult.match);
                    lineIndex = blockResult.endLine;
                }
                continue;
            }
        }

        const cursorChar = cursor && cursor.line === lineIndex ? cursor.character : null;
        scanInlineSegmentsOnLine(lineText, lineIndex, results, cursorChar);
    }

    return results;
}
