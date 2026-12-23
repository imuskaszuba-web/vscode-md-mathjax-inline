import * as vscode from "vscode";
import { createExtensionLogger, ExtensionLogger } from "./logger";
import { MathMatch, parseMarkdownMath } from "./markdownMathParser";
import { MathJaxSvgRenderer } from "./mathjaxRenderer";

// Configuration
const CONFIG_SECTION = "mdMathjaxInline";

type UnfoldMode = "line" | "formula";

interface ExtensionConfig {
    enableInlineRender: boolean;
    enableHoverPreview: boolean;
    inlineBlockMath: boolean;
    unfoldMode: UnfoldMode;
    scale: number;
    hoverScale: number;
    debounceMs: number;
}

// Function definitions
function readConfig(): ExtensionConfig {
    const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const rawUnfold = cfg.get<string>("unfoldMode", "formula");
    return {
        enableInlineRender: cfg.get<boolean>("enableInlineRender", true),
        enableHoverPreview: cfg.get<boolean>("enableHoverPreview", true),
        inlineBlockMath: cfg.get<boolean>("inlineBlockMath", false),
        unfoldMode: rawUnfold === "line" ? "line" : "formula",
        scale: cfg.get<number>("scale", 1.05),
        hoverScale: cfg.get<number>("hoverScale", 1.35),
        debounceMs: cfg.get<number>("debounceMs", 180)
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
    private appliedHiddenSignature = "";
    private lastEditor: vscode.TextEditor | undefined;
    private lastDocumentUri = "";
    private lastDocumentVersion = -1;
    private lastDocumentKey = "";
    private lastParsedMatches: MathMatch[] = [];
    private lastRenderStateSignature = "";
    private debounceTimer: NodeJS.Timeout | undefined;
    private readonly hideSourceDecoration: vscode.TextEditorDecorationType;

    constructor(
        private readonly renderer: MathJaxSvgRenderer,
        private readonly logger: ExtensionLogger
    ) {
        this.hideSourceDecoration = vscode.window.createTextEditorDecorationType({
            textDecoration: "none; font-size: 0; color: transparent;",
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
            for (const key of this.appliedRangesByKey.keys()) {
                const dec = this.decorationPool.get(key);
                if (dec) {
                    targetEditor.setDecorations(dec, []);
                }
            }
        }
        this.appliedRangesByKey.clear();
        this.appliedHiddenSignature = "";
        this.lastRenderStateSignature = "";
    }

    public updateEditor(editor: vscode.TextEditor, isMouseSelection = false): void {
        const config = readConfig();
        const target = editor.document.uri.fsPath || editor.document.uri.toString();

        if (this.lastEditor !== editor) {
            this.appliedRangesByKey.clear();
            this.appliedHiddenSignature = "";
            this.lastRenderStateSignature = "";
            this.lastEditor = editor;
        }

        if (!config.enableInlineRender || editor.document.languageId !== "markdown") {
            if (this.appliedRangesByKey.size > 0 || this.appliedHiddenSignature !== "") {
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
        const excludedSignatures: string[] = [];

        for (const match of matches) {
            if (match.display && (!config.inlineBlockMath || !match.isSingleLine)) {
                continue;
            }
            if (!isRangeVisible(editor, match.range)) {
                continue;
            }
            if (shouldUnfoldMatch(editor.selections, match.range, config.unfoldMode, isMouseSelection)) {
                excludedSignatures.push(serializeRange(match.range));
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
            { dataUri: string; widthPx: number; heightPx: number; verticalAlignPx: number }
        >();
        const nextHiddenRanges: vscode.Range[] = [];
        let renderedCount = 0;

        for (const match of visibleMatches) {
            const rendered = this.renderer.renderToDataUri(
                match.tex,
                match.display,
                color,
                config.scale,
                true
            );
            if (!rendered) {
                continue;
            }

            const key = `${rendered.svgDataUri}|${rendered.widthPx}|${rendered.heightPx}|${rendered.verticalAlignPx}`;
            const bucket = nextRangesByKey.get(key);
            if (bucket) {
                bucket.push(match.range);
            } else {
                nextRangesByKey.set(key, [match.range]);
                nextDecorationSpecs.set(key, {
                    dataUri: rendered.svgDataUri,
                    widthPx: rendered.widthPx,
                    heightPx: rendered.heightPx,
                    verticalAlignPx: rendered.verticalAlignPx
                });
            }
            nextHiddenRanges.push(match.range);
            renderedCount++;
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
                dec = vscode.window.createTextEditorDecorationType({
                    before: {
                        contentIconPath: vscode.Uri.parse(spec.dataUri),
                        height: `${spec.heightPx}px`,
                        width: `${spec.widthPx}px`,
                        margin: "0 2px",
                        textDecoration: `none; vertical-align: ${spec.verticalAlignPx}px;`
                    }
                });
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
    }
}

function createMathHoverProvider(renderer: MathJaxSvgRenderer): vscode.HoverProvider {
    return {
        provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | null {
            const config = readConfig();
            if (!config.enableHoverPreview) {
                return null;
            }

            const matches: MathMatch[] = parseMarkdownMath(document);
            const hit = matches.find((m) => m.range.contains(position));
            if (!hit) {
                return null;
            }

            const color = getThemeForegroundColor();
            const rendered = renderer.renderToDataUri(
                hit.tex,
                hit.display,
                color,
                config.hoverScale,
                false
            );
            if (!rendered) {
                return null;
            }

            const md = new vscode.MarkdownString(`![math](${rendered.svgDataUri})`);
            md.isTrusted = true;
            return new vscode.Hover(md, hit.range);
        }
    };
}

// Main entry points
export function activate(context: vscode.ExtensionContext): void {
    const logger = createExtensionLogger(context.logUri.fsPath);
    const renderer = new MathJaxSvgRenderer();
    const controller = new InlineMathController(renderer, logger);

    logger.log("extension", "activating", "initialized MathJax 3 offline renderer");

    const hoverRegistration = vscode.languages.registerHoverProvider(
        { language: "markdown" },
        createMathHoverProvider(renderer)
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
            logger.log("command:clearCache", "cleared SVG cache and decoration pool", "ok");
        }
    );

    context.subscriptions.push(
        logger,
        controller,
        hoverRegistration,
        toggleCommand,
        clearCacheCommand,
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            controller.scheduleUpdate(editor, true);
        }),
        vscode.workspace.onDidChangeTextDocument((event) => {
            const active = vscode.window.activeTextEditor;
            if (active && event.document === active.document) {
                controller.scheduleUpdate(active, false);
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
            }
        }),
        vscode.window.onDidChangeActiveColorTheme(() => {
            controller.scheduleUpdate(vscode.window.activeTextEditor, true);
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration(CONFIG_SECTION)) {
                controller.scheduleUpdate(vscode.window.activeTextEditor, true);
            }
        })
    );

    if (vscode.window.activeTextEditor) {
        controller.scheduleUpdate(vscode.window.activeTextEditor, true);
    }
}

export function deactivate(): void {
    // All disposables are cleaned up via context.subscriptions.
}
