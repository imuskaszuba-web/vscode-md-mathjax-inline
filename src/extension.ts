import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { createExtensionLogger, ExtensionLogger } from "./logger";
import { ImageMatch, parseMarkdownImages, readLocalImageDimensions } from "./markdownImageParser";
import { MathMatch, parseMarkdownMath } from "./markdownMathParser";
import { MathJaxSvgRenderer, RenderResult } from "./mathjaxRenderer";

// Configuration
const CONFIG_SECTION = "mdMathjaxInline";

type UnfoldMode = "line" | "formula";

interface ExtensionConfig {
    enableInlineRender: boolean;
    enableHoverPreview: boolean;
    inlineBlockMath: boolean;
    unfoldMode: UnfoldMode;
    livePreviewWhileEditing: boolean;
    scale: number;
    hoverScale: number;
    debounceMs: number;
    enableImageHoverPreview: boolean;
    enableImageGutterIcon: boolean;
    imageHoverMaxWidth: number;
    imageHoverMaxHeight: number;
}

// Function definitions
function readConfig(): ExtensionConfig {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const rawUnfold = cfg.get<string>("unfoldMode", "formula");
    return {
        enableInlineRender: cfg.get<boolean>("enableInlineRender", true),
        enableHoverPreview: cfg.get<boolean>("enableHoverPreview", true),
        inlineBlockMath: cfg.get<boolean>("inlineBlockMath", true),
        unfoldMode: rawUnfold === "line" ? "line" : "formula",
        livePreviewWhileEditing: cfg.get<boolean>("livePreviewWhileEditing", true),
        scale: cfg.get<number>("scale", 1.05),
        hoverScale: cfg.get<number>("hoverScale", 1.35),
        debounceMs: cfg.get<number>("debounceMs", 180),
        enableImageHoverPreview: cfg.get<boolean>("enableImageHoverPreview", true),
        enableImageGutterIcon: cfg.get<boolean>("enableImageGutterIcon", true),
        imageHoverMaxWidth: cfg.get<number>("imageHoverMaxWidth", 640),
        imageHoverMaxHeight: cfg.get<number>("imageHoverMaxHeight", 480)
    };
}

function getThemeForegroundColor(): string {
    switch (vscode.window.activeColorTheme.kind) {
        case vscode.ColorThemeKind.Light:
            return "#1f2328";
        case vscode.ColorThemeKind.HighContrastLight:
            return "#000000";
        case vscode.ColorThemeKind.HighContrast:
            return "#ffffff";
        case vscode.ColorThemeKind.Dark:
        default:
            return "#d4d4d4";
    }
}

function shouldUnfoldMatch(
    selections: readonly vscode.Selection[],
    range: vscode.Range,
    unfoldMode: UnfoldMode,
    isMouseSelection: boolean
): boolean {
    const formulaHitRange = isMouseSelection
        ? new vscode.Range(
            range.start.line,
            Math.max(0, range.start.character - 1),
            range.end.line,
            range.end.character
        )
        : range;

    for (const sel of selections) {
        if (unfoldMode === "line") {
            const selStartLine = Math.min(sel.start.line, sel.end.line);
            const selEndLine = Math.max(sel.start.line, sel.end.line);
            if (selEndLine >= range.start.line && selStartLine <= range.end.line) {
                return true;
            }
            continue;
        }

        if (sel.intersection(formulaHitRange) !== undefined) {
            return true;
        }
        if (formulaHitRange.contains(sel.active) || formulaHitRange.contains(sel.anchor)) {
            return true;
        }
    }
    return false;
}

function isRangeVisible(editor: vscode.TextEditor, range: vscode.Range): boolean {
    const marginLines = 25;
    for (const visible of editor.visibleRanges) {
        const expandedStart = Math.max(0, visible.start.line - marginLines);
        const expandedEnd = visible.end.line + marginLines;
        if (range.end.line >= expandedStart && range.start.line <= expandedEnd) {
            return true;
        }
    }
    return false;
}

function serializeRange(range: vscode.Range): string {
    return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`;
}

function serializeRanges(ranges: readonly vscode.Range[]): string {
    return ranges.map(serializeRange).join(",");
}

function serializeVisibleRanges(editor: vscode.TextEditor): string {
    return editor.visibleRanges.map(serializeRange).join(",");
}

class InlineMathController implements vscode.Disposable {
    private readonly decorationPool = new Map<string, vscode.TextEditorDecorationType>();
    private readonly appliedRangesByKey = new Map<string, string>();
    private readonly lastValidLiveRenderByLine = new Map<number, RenderResult>();
    private appliedHiddenSignature = "";
    private appliedHiddenBlockSignature = "";
    private lastEditor: vscode.TextEditor | undefined;
    private lastDocumentUri = "";
    private lastDocumentVersion = -1;
    private lastDocumentKey = "";
    private lastParsedMatches: MathMatch[] = [];
    private lastRenderStateSignature = "";
    private debounceTimer: NodeJS.Timeout | undefined;
    private readonly hideSourceDecoration: vscode.TextEditorDecorationType;
    private readonly hideBlockSourceDecoration: vscode.TextEditorDecorationType;

    constructor(
        private readonly renderer: MathJaxSvgRenderer,
        private readonly logger: ExtensionLogger
    ) {
        this.hideSourceDecoration = vscode.window.createTextEditorDecorationType({
            textDecoration: "none; font-size: 0; color: transparent;",
            rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
        });
        this.hideBlockSourceDecoration = vscode.window.createTextEditorDecorationType({
            color: "transparent",
            rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
        });
    }

    public scheduleUpdate(
        editor: vscode.TextEditor | undefined,
        immediate: boolean,
        selectionKind?: vscode.TextEditorSelectionChangeKind
    ): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
        }

        if (!editor || editor.document.languageId !== "markdown") {
            this.clearAppliedDecorations(editor);
            return;
        }

        const isMouseSelection = selectionKind === vscode.TextEditorSelectionChangeKind.Mouse;
        if (immediate) {
            this.updateEditor(editor, isMouseSelection);
            return;
        }

        const { debounceMs } = readConfig();
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this.updateEditor(editor, isMouseSelection);
        }, debounceMs);
    }

    public isDocumentVersionChanged(document: vscode.TextDocument): boolean {
        return (
            document.uri.toString() !== this.lastDocumentUri ||
            document.version !== this.lastDocumentVersion
        );
    }

    public resetCacheAndDecorations(editor?: vscode.TextEditor): void {
        this.clearAppliedDecorations(editor ?? this.lastEditor);
        for (const dec of this.decorationPool.values()) {
            dec.dispose();
        }
        this.decorationPool.clear();
        this.lastValidLiveRenderByLine.clear();
        this.lastDocumentUri = "";
        this.lastDocumentVersion = -1;
        this.lastDocumentKey = "";
        this.lastParsedMatches = [];
        this.lastRenderStateSignature = "";
    }

    public clearAppliedDecorations(editor?: vscode.TextEditor): void {
        const targetEditor = editor ?? this.lastEditor;
        if (targetEditor) {
            targetEditor.setDecorations(this.hideSourceDecoration, []);
            targetEditor.setDecorations(this.hideBlockSourceDecoration, []);
            for (const key of this.appliedRangesByKey.keys()) {
                const dec = this.decorationPool.get(key);
                if (dec) {
                    targetEditor.setDecorations(dec, []);
                }
            }
        }
        this.appliedRangesByKey.clear();
        this.appliedHiddenSignature = "";
        this.appliedHiddenBlockSignature = "";
        this.lastRenderStateSignature = "";
    }

    public updateEditor(editor: vscode.TextEditor, isMouseSelection = false): void {
        const config = readConfig();
        const target = editor.document.uri.fsPath || editor.document.uri.toString();

        if (this.lastEditor !== editor) {
            this.appliedRangesByKey.clear();
            this.lastValidLiveRenderByLine.clear();
            this.appliedHiddenSignature = "";
            this.appliedHiddenBlockSignature = "";
            this.lastRenderStateSignature = "";
            this.lastEditor = editor;
        }

        if (!config.enableInlineRender || editor.document.languageId !== "markdown") {
            if (
                this.appliedRangesByKey.size > 0 ||
                this.appliedHiddenSignature !== "" ||
                this.appliedHiddenBlockSignature !== ""
            ) {
                this.clearAppliedDecorations(editor);
                this.logger.log(target, "inline_render skipped", "disabled_or_non_markdown");
            }
            return;
        }

        const docUri = editor.document.uri.toString();
        const docKey = `${docUri}@${editor.document.version}`;
        if (docKey !== this.lastDocumentKey) {
            this.lastParsedMatches = parseMarkdownMath(editor.document, editor.selection?.active);
            this.lastDocumentUri = docUri;
            this.lastDocumentVersion = editor.document.version;
            this.lastDocumentKey = docKey;
        }

        const matches = this.lastParsedMatches;
        const color = getThemeForegroundColor();
        const visibleMatches: MathMatch[] = [];
        const editingMatches: MathMatch[] = [];
        const excludedSignatures: string[] = [];

        for (const match of matches) {
            if (match.display && !config.inlineBlockMath) {
                continue;
            }
            if (!isRangeVisible(editor, match.range)) {
                continue;
            }
            if (shouldUnfoldMatch(editor.selections, match.range, config.unfoldMode, isMouseSelection)) {
                excludedSignatures.push(serializeRange(match.range));
                editingMatches.push(match);
                continue;
            }
            visibleMatches.push(match);
        }

        const renderStateSignature = [
            docKey,
            color,
            config.scale.toFixed(2),
            String(config.inlineBlockMath),
            config.unfoldMode,
            String(config.livePreviewWhileEditing),
            serializeVisibleRanges(editor),
            excludedSignatures.join(",")
        ].join("|");

        // Short-circuit when cursor moves without changing which formulas are unfolded.
        if (renderStateSignature === this.lastRenderStateSignature) {
            return;
        }
        this.lastRenderStateSignature = renderStateSignature;

        const nextRangesByKey = new Map<string, vscode.Range[]>();
        const nextDecorationSpecs = new Map<
            string,
            {
                placement: "before" | "after" | "block";
                dataUri: string;
                widthPx: number;
                heightPx: number;
                verticalAlignPx: number;
            }
        >();
        const nextHiddenRanges: vscode.Range[] = [];
        const nextHiddenBlockRanges: vscode.Range[] = [];
        let renderedCount = 0;

        for (const match of visibleMatches) {
            const isMultiLineBlock = match.display && !match.isSingleLine;
            const lineSpan = match.range.end.line - match.range.start.line + 1;
            const maxHeightPx = isMultiLineBlock
                ? Math.min(Math.max(40, lineSpan * 20), 120)
                : 36;
            const effectiveScale = isMultiLineBlock ? config.scale * 1.15 : config.scale;

            const rendered = this.renderer.renderToDataUri(
                match.tex,
                match.display,
                color,
                effectiveScale,
                maxHeightPx
            );
            if (!rendered) {
                continue;
            }

            if (isMultiLineBlock) {
                const midLine = Math.floor((match.range.start.line + match.range.end.line) / 2);
                const midLineRange = editor.document.lineAt(midLine).range;
                const anchorRange = midLineRange.isEmpty
                    ? editor.document.lineAt(match.range.start.line).range
                    : midLineRange;
                const key = `M|${rendered.svgDataUri}|${rendered.widthPx}|${rendered.heightPx}`;
                const bucket = nextRangesByKey.get(key);
                if (bucket) {
                    bucket.push(anchorRange);
                } else {
                    nextRangesByKey.set(key, [anchorRange]);
                    nextDecorationSpecs.set(key, {
                        placement: "block",
                        dataUri: rendered.svgDataUri,
                        widthPx: rendered.widthPx,
                        heightPx: rendered.heightPx,
                        verticalAlignPx: 0
                    });
                }
                // Use color-only transparent hiding on multi-line blocks so the line box keeps
                // normal font-size and height; applying `font-size: 0` to a whole line collapses it.
                for (let ln = match.range.start.line; ln <= match.range.end.line; ln++) {
                    const lineRange = editor.document.lineAt(ln).range;
                    if (!lineRange.isEmpty) {
                        nextHiddenBlockRanges.push(lineRange);
                    }
                }
                renderedCount++;
                continue;
            }

            const key = `B|${rendered.svgDataUri}|${rendered.widthPx}|${rendered.heightPx}|${rendered.verticalAlignPx}`;
            const bucket = nextRangesByKey.get(key);
            if (bucket) {
                bucket.push(match.range);
            } else {
                nextRangesByKey.set(key, [match.range]);
                nextDecorationSpecs.set(key, {
                    placement: "before",
                    dataUri: rendered.svgDataUri,
                    widthPx: rendered.widthPx,
                    heightPx: rendered.heightPx,
                    verticalAlignPx: rendered.verticalAlignPx
                });
            }
            nextHiddenRanges.push(match.range);
            renderedCount++;
        }

        if (config.livePreviewWhileEditing) {
            for (const match of editingMatches) {
                if (!match.isSingleLine) {
                    continue;
                }
                const fresh = this.renderer.renderToDataUri(
                    match.tex,
                    match.display,
                    color,
                    config.scale,
                    36
                );
                if (fresh) {
                    this.lastValidLiveRenderByLine.set(match.range.start.line, fresh);
                }
                const rendered = fresh ?? this.lastValidLiveRenderByLine.get(match.range.start.line);
                if (!rendered) {
                    continue;
                }

                const key = `A|${rendered.svgDataUri}|${rendered.widthPx}|${rendered.heightPx}|${rendered.verticalAlignPx}`;
                const bucket = nextRangesByKey.get(key);
                if (bucket) {
                    bucket.push(match.range);
                } else {
                    nextRangesByKey.set(key, [match.range]);
                    nextDecorationSpecs.set(key, {
                        placement: "after",
                        dataUri: rendered.svgDataUri,
                        widthPx: rendered.widthPx,
                        heightPx: rendered.heightPx,
                        verticalAlignPx: rendered.verticalAlignPx
                    });
                }
            }
        }

        // Remove decorations only for keys no longer active on screen.
        for (const oldKey of Array.from(this.appliedRangesByKey.keys())) {
            if (!nextRangesByKey.has(oldKey)) {
                const dec = this.decorationPool.get(oldKey);
                if (dec) {
                    editor.setDecorations(dec, []);
                }
                this.appliedRangesByKey.delete(oldKey);
            }
        }

        // Apply only keys whose range list actually changed.
        let updatedKeys = 0;
        for (const [key, ranges] of nextRangesByKey.entries()) {
            const rangeSig = serializeRanges(ranges);
            if (this.appliedRangesByKey.get(key) === rangeSig) {
                continue;
            }

            let dec = this.decorationPool.get(key);
            if (!dec) {
                const spec = nextDecorationSpecs.get(key)!;
                const iconUri = vscode.Uri.parse(spec.dataUri);
                if (spec.placement === "before") {
                    dec = vscode.window.createTextEditorDecorationType({
                        before: {
                            contentIconPath: iconUri,
                            height: `${spec.heightPx}px`,
                            width: `${spec.widthPx}px`,
                            margin: "0 2px",
                            textDecoration: `none; vertical-align: ${spec.verticalAlignPx}px;`
                        }
                    });
                } else if (spec.placement === "block") {
                    dec = vscode.window.createTextEditorDecorationType({
                        before: {
                            contentIconPath: iconUri,
                            height: `${spec.heightPx}px`,
                            width: `${spec.widthPx}px`,
                            margin: "0 0 0 16px",
                            textDecoration: "none; vertical-align: middle;"
                        }
                    });
                } else {
                    dec = vscode.window.createTextEditorDecorationType({
                        after: {
                            contentIconPath: iconUri,
                            height: `${spec.heightPx}px`,
                            width: `${spec.widthPx}px`,
                            margin: "0 4px 0 8px",
                            border: "1px solid rgba(128, 128, 128, 0.35)",
                            textDecoration: `none; vertical-align: ${spec.verticalAlignPx}px; border-radius: 3px; padding: 0 3px;`
                        }
                    });
                }
                this.decorationPool.set(key, dec);
            }

            editor.setDecorations(dec, ranges);
            this.appliedRangesByKey.set(key, rangeSig);
            updatedKeys++;
        }

        const nextHiddenSig = serializeRanges(nextHiddenRanges);
        if (nextHiddenSig !== this.appliedHiddenSignature) {
            editor.setDecorations(this.hideSourceDecoration, nextHiddenRanges);
            this.appliedHiddenSignature = nextHiddenSig;
        }

        const nextHiddenBlockSig = serializeRanges(nextHiddenBlockRanges);
        if (nextHiddenBlockSig !== this.appliedHiddenBlockSignature) {
            editor.setDecorations(this.hideBlockSourceDecoration, nextHiddenBlockRanges);
            this.appliedHiddenBlockSignature = nextHiddenBlockSig;
        }

        this.trimDecorationPool();

        this.logger.log(
            target,
            `parsed=${matches.length}, rendered=${renderedCount}, diffUpdated=${updatedKeys}`,
            `ok (pool=${this.decorationPool.size}, cache=${this.renderer.getCacheSize()})`
        );
    }

    private trimDecorationPool(): void {
        const maxPoolSize = 300;
        if (this.decorationPool.size <= maxPoolSize) {
            return;
        }
        for (const [key, dec] of this.decorationPool.entries()) {
            if (this.decorationPool.size <= maxPoolSize) {
                break;
            }
            if (!this.appliedRangesByKey.has(key)) {
                dec.dispose();
                this.decorationPool.delete(key);
            }
        }
    }

    public dispose(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
        }
        this.resetCacheAndDecorations();
        this.hideSourceDecoration.dispose();
        this.hideBlockSourceDecoration.dispose();
    }
}

function formatFileSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

class ImageGutterController implements vscode.Disposable {
    private readonly gutterPool = new Map<string, vscode.TextEditorDecorationType>();
    private readonly appliedRangesByPath = new Map<string, string>();
    private lastEditor: vscode.TextEditor | undefined;
    private lastDocumentKey = "";
    private lastParsedImages: ImageMatch[] = [];
    private lastStateSignature = "";
    private debounceTimer: NodeJS.Timeout | undefined;

    constructor(private readonly logger: ExtensionLogger) {}

    public scheduleUpdate(editor: vscode.TextEditor | undefined, immediate: boolean): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = undefined;
        }

        if (!editor || editor.document.languageId !== "markdown") {
            this.clearAppliedDecorations(editor);
            return;
        }

        if (immediate) {
            this.updateEditor(editor);
            return;
        }

        const { debounceMs } = readConfig();
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = undefined;
            this.updateEditor(editor);
        }, debounceMs);
    }

    public resetCacheAndDecorations(editor?: vscode.TextEditor): void {
        this.clearAppliedDecorations(editor ?? this.lastEditor);
        for (const dec of this.gutterPool.values()) {
            dec.dispose();
        }
        this.gutterPool.clear();
        this.lastDocumentKey = "";
        this.lastParsedImages = [];
        this.lastStateSignature = "";
    }

    public clearAppliedDecorations(editor?: vscode.TextEditor): void {
        const targetEditor = editor ?? this.lastEditor;
        if (targetEditor) {
            for (const filePath of this.appliedRangesByPath.keys()) {
                const dec = this.gutterPool.get(filePath);
                if (dec) {
                    targetEditor.setDecorations(dec, []);
                }
            }
        }
        this.appliedRangesByPath.clear();
        this.lastStateSignature = "";
    }

    public updateEditor(editor: vscode.TextEditor): void {
        const config = readConfig();
        const target = editor.document.uri.fsPath || editor.document.uri.toString();

        if (this.lastEditor !== editor) {
            this.appliedRangesByPath.clear();
            this.lastStateSignature = "";
            this.lastEditor = editor;
        }

        if (!config.enableImageGutterIcon || editor.document.languageId !== "markdown") {
            if (this.appliedRangesByPath.size > 0) {
                this.clearAppliedDecorations(editor);
            }
            return;
        }

        const docKey = `${editor.document.uri.toString()}@${editor.document.version}`;
        if (docKey !== this.lastDocumentKey) {
            this.lastParsedImages = parseMarkdownImages(editor.document);
            this.lastDocumentKey = docKey;
        }

        const stateSig = `${docKey}|${serializeVisibleRanges(editor)}`;
        if (stateSig === this.lastStateSignature) {
            return;
        }
        this.lastStateSignature = stateSig;

        const nextRangesByPath = new Map<string, vscode.Range[]>();
        const seenLines = new Set<number>();

        for (const img of this.lastParsedImages) {
            if (!img.resolvedFilePath) {
                continue;
            }
            if (!isRangeVisible(editor, img.range)) {
                continue;
            }
            // Show one gutter icon per line even if multiple images appear on the same line.
            const line = img.range.start.line;
            if (seenLines.has(line)) {
                continue;
            }
            seenLines.add(line);

            const lineRange = new vscode.Range(line, 0, line, 0);
            const bucket = nextRangesByPath.get(img.resolvedFilePath);
            if (bucket) {
                bucket.push(lineRange);
            } else {
                nextRangesByPath.set(img.resolvedFilePath, [lineRange]);
            }
        }

        for (const oldPath of Array.from(this.appliedRangesByPath.keys())) {
            if (!nextRangesByPath.has(oldPath)) {
                const dec = this.gutterPool.get(oldPath);
                if (dec) {
                    editor.setDecorations(dec, []);
                }
                this.appliedRangesByPath.delete(oldPath);
            }
        }

        let updatedCount = 0;
        for (const [filePath, ranges] of nextRangesByPath.entries()) {
            const rangeSig = serializeRanges(ranges);
            if (this.appliedRangesByPath.get(filePath) === rangeSig) {
                continue;
            }

            let dec = this.gutterPool.get(filePath);
            if (!dec) {
                dec = vscode.window.createTextEditorDecorationType({
                    gutterIconPath: vscode.Uri.file(filePath),
                    gutterIconSize: "contain"
                });
                this.gutterPool.set(filePath, dec);
            }
            editor.setDecorations(dec, ranges);
            this.appliedRangesByPath.set(filePath, rangeSig);
            updatedCount++;
        }

        if (updatedCount > 0) {
            this.logger.log(
                target,
                `image_gutters=${seenLines.size}, diffUpdated=${updatedCount}`,
                `ok (pool=${this.gutterPool.size})`
            );
        }
    }

    public dispose(): void {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
        }
        this.resetCacheAndDecorations();
    }
}

function buildImageHover(hit: ImageMatch, maxWidth: number, maxHeight: number): vscode.Hover | null {
    if (hit.resolvedFilePath) {
        const fileUri = vscode.Uri.file(hit.resolvedFilePath);
        const uri = fileUri.toString();
        const fileName = path.basename(hit.resolvedFilePath);
        const dims = readLocalImageDimensions(hit.resolvedFilePath);

        let imgTag: string;
        let dimText = "";
        if (dims) {
            const ratio = Math.min(1, maxWidth / dims.width, maxHeight / dims.height);
            const displayWidth = Math.max(1, Math.round(dims.width * ratio));
            const displayHeight = Math.max(1, Math.round(dims.height * ratio));
            imgTag = `<img src="${uri}" width="${displayWidth}" height="${displayHeight}" />`;
            dimText = ` · ${dims.width}×${dims.height}`;
        } else {
            imgTag = `<img src="${uri}" width="${maxWidth}" />`;
        }

        let sizeText = "";
        try {
            const stats = fs.statSync(hit.resolvedFilePath);
            sizeText = ` · ${formatFileSize(stats.size)}`;
        } catch {
            sizeText = "";
        }

        const openCommandArgs = encodeURIComponent(JSON.stringify([fileUri]));
        const md = new vscode.MarkdownString();
        md.isTrusted = true;
        md.supportHtml = true;
        md.appendMarkdown(`${imgTag}\n\n`);
        md.appendMarkdown(`\`${fileName}\`${dimText}${sizeText} · [Open Image](command:vscode.open?${openCommandArgs})`);
        return new vscode.Hover(md, hit.range);
    }

    if (hit.remoteUrl) {
        const md = new vscode.MarkdownString();
        md.isTrusted = true;
        md.supportHtml = true;
        md.appendMarkdown(`<img src="${hit.remoteUrl}" width="${maxWidth}" />`);
        return new vscode.Hover(md, hit.range);
    }

    return null;
}

function createMarkdownHoverProvider(renderer: MathJaxSvgRenderer): vscode.HoverProvider {
    return {
        provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | null {
            const config = readConfig();

            if (config.enableHoverPreview) {
                const matches: MathMatch[] = parseMarkdownMath(document);
                const hit = matches.find((m) => m.range.contains(position));
                if (hit) {
                    const color = getThemeForegroundColor();
                    const rendered = renderer.renderToDataUri(
                        hit.tex,
                        hit.display,
                        color,
                        config.hoverScale,
                        null
                    );
                    if (rendered) {
                        const md = new vscode.MarkdownString(`![math](${rendered.svgDataUri})`);
                        md.isTrusted = true;
                        return new vscode.Hover(md, hit.range);
                    }
                }
            }

            if (config.enableImageHoverPreview) {
                const images = parseMarkdownImages(document);
                const imageHit = images.find((img) => img.range.contains(position));
                if (imageHit) {
                    return buildImageHover(imageHit, config.imageHoverMaxWidth, config.imageHoverMaxHeight);
                }
            }

            return null;
        }
    };
}

// Main entry points
export function activate(context: vscode.ExtensionContext): void {
    const logger = createExtensionLogger(context.logUri.fsPath);
    const renderer = new MathJaxSvgRenderer();
    const controller = new InlineMathController(renderer, logger);
    const imageGutterController = new ImageGutterController(logger);

    logger.log("extension", "activating", "initialized MathJax 3 offline renderer and image preview");

    const hoverRegistration = vscode.languages.registerHoverProvider(
        { language: "markdown" },
        createMarkdownHoverProvider(renderer)
    );

    const toggleCommand = vscode.commands.registerCommand(
        "mdMathjaxInline.toggleInlineRender",
        async () => {
            const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
            const current = cfg.get<boolean>("enableInlineRender", true);
            await cfg.update("enableInlineRender", !current, vscode.ConfigurationTarget.Global);
            controller.scheduleUpdate(vscode.window.activeTextEditor, true);
            logger.log("command:toggleInlineRender", "updated setting", `enableInlineRender=${!current}`);
        }
    );

    const clearCacheCommand = vscode.commands.registerCommand(
        "mdMathjaxInline.clearCache",
        () => {
            renderer.clearCache();
            controller.resetCacheAndDecorations(vscode.window.activeTextEditor);
            controller.scheduleUpdate(vscode.window.activeTextEditor, true);
            imageGutterController.resetCacheAndDecorations(vscode.window.activeTextEditor);
            imageGutterController.scheduleUpdate(vscode.window.activeTextEditor, true);
            logger.log("command:clearCache", "cleared SVG cache, decoration pool, and image gutters", "ok");
        }
    );

    context.subscriptions.push(
        logger,
        controller,
        imageGutterController,
        hoverRegistration,
        toggleCommand,
        clearCacheCommand,
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            controller.scheduleUpdate(editor, true);
            imageGutterController.scheduleUpdate(editor, true);
        }),
        vscode.workspace.onDidChangeTextDocument((event) => {
            const active = vscode.window.activeTextEditor;
            if (active && event.document === active.document) {
                controller.scheduleUpdate(active, false);
                imageGutterController.scheduleUpdate(active, false);
            }
        }),
        vscode.window.onDidChangeTextEditorSelection((event) => {
            if (event.textEditor === vscode.window.activeTextEditor) {
                // If selection changed due to a text edit (version bumped), keep debouncing
                // instead of overriding onDidChangeTextDocument with immediate full re-parses.
                const isEditDriven = controller.isDocumentVersionChanged(event.textEditor.document);
                controller.scheduleUpdate(event.textEditor, !isEditDriven, event.kind);
            }
        }),
        vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
            if (event.textEditor === vscode.window.activeTextEditor) {
                controller.scheduleUpdate(event.textEditor, false);
                imageGutterController.scheduleUpdate(event.textEditor, false);
            }
        }),
        vscode.window.onDidChangeActiveColorTheme(() => {
            controller.scheduleUpdate(vscode.window.activeTextEditor, true);
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration(CONFIG_SECTION)) {
                controller.scheduleUpdate(vscode.window.activeTextEditor, true);
                imageGutterController.scheduleUpdate(vscode.window.activeTextEditor, true);
            }
        })
    );

    if (vscode.window.activeTextEditor) {
        controller.scheduleUpdate(vscode.window.activeTextEditor, true);
        imageGutterController.scheduleUpdate(vscode.window.activeTextEditor, true);
    }
}

export function deactivate(): void {
    // All disposables are cleaned up via context.subscriptions.
}
