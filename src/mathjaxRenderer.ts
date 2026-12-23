import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";

// Configuration
const MAX_CACHE_ENTRIES = 500;
const BASE_EX_IN_PX = 8.2;
const MAX_INLINE_HEIGHT_PX = 36;
const MIN_SVG_HEIGHT_PX = 12;

// Function definitions
export interface RenderResult {
    svgDataUri: string;
    heightPx: number;
    widthPx: number;
    verticalAlignPx: number;
}

export class MathJaxSvgRenderer {
    private readonly adaptor = liteAdaptor();
    private readonly mathDocument: ReturnType<typeof mathjax.document>;
    private readonly cache = new Map<string, RenderResult>();

    constructor() {
        RegisterHTMLHandler(this.adaptor);
        const texInput = new TeX({ packages: AllPackages });
        // fontCache: "none" embeds glyph paths directly into each SVG so data URIs render standalone.
        const svgOutput = new SVG({ fontCache: "none" });
        this.mathDocument = mathjax.document("", {
            InputJax: texInput,
            OutputJax: svgOutput
        });
    }

    public clearCache(): void {
        this.cache.clear();
    }

    public getCacheSize(): number {
        return this.cache.size;
    }

    public renderToDataUri(
        tex: string,
        display: boolean,
        color: string,
        scale: number,
        clampHeightForInline: boolean
    ): RenderResult | null {
        const cacheKey = `${display ? "D" : "I"}|${color}|${scale.toFixed(2)}|${clampHeightForInline ? "C" : "F"}|${tex}`;
        const cached = this.cache.get(cacheKey);
        if (cached) {
            return cached;
        }

        try {
            const node = this.mathDocument.convert(tex, { display });
            const containerHtml = this.adaptor.innerHTML(node);
            const svgMatch = /<svg[\s\S]*?<\/svg>/.exec(containerHtml);
            if (!svgMatch) {
                return null;
            }

            let svgMarkup = svgMatch[0];
            // Bail out silently when MathJax emits an merror node for incomplete/invalid TeX.
            if (svgMarkup.includes('data-mml-node="merror"')) {
                return null;
            }

            const widthEx = parseExAttribute(svgMarkup, "width") ?? 2;
            const heightEx = parseExAttribute(svgMarkup, "height") ?? 1.8;
            const verticalAlignEx = parseVerticalAlignEx(svgMarkup);

            let heightPx = Math.max(MIN_SVG_HEIGHT_PX, heightEx * BASE_EX_IN_PX * scale);
            let widthPx = Math.max(MIN_SVG_HEIGHT_PX * 0.5, widthEx * BASE_EX_IN_PX * scale);
            let verticalAlignPx = verticalAlignEx * BASE_EX_IN_PX * scale;

            if (clampHeightForInline && heightPx > MAX_INLINE_HEIGHT_PX) {
                const ratio = MAX_INLINE_HEIGHT_PX / heightPx;
                heightPx = MAX_INLINE_HEIGHT_PX;
                widthPx = widthPx * ratio;
                verticalAlignPx = verticalAlignPx * ratio;
            }

            const roundedWidth = Number(widthPx.toFixed(1));
            const roundedHeight = Number(heightPx.toFixed(1));
            const roundedVerticalAlign = Number(verticalAlignPx.toFixed(1));

            svgMarkup = svgMarkup
                .replace(/\bwidth="[^"]*"/, `width="${roundedWidth}px"`)
                .replace(/\bheight="[^"]*"/, `height="${roundedHeight}px"`)
                .replace(/currentColor/g, color);

            if (!svgMarkup.includes("xmlns=")) {
                svgMarkup = svgMarkup.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
            }

            const base64 = Buffer.from(svgMarkup, "utf8").toString("base64");
            const result: RenderResult = {
                svgDataUri: `data:image/svg+xml;base64,${base64}`,
                heightPx: roundedHeight,
                widthPx: roundedWidth,
                verticalAlignPx: roundedVerticalAlign
            };

            this.remember(cacheKey, result);
            return result;
        } catch {
            return null;
        }
    }

    private remember(key: string, value: RenderResult): void {
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }
        this.cache.set(key, value);
    }
}

function parseExAttribute(svg: string, attrName: "width" | "height"): number | null {
    const pattern = new RegExp(`\\b${attrName}="([\\d.]+)ex"`);
    const match = pattern.exec(svg);
    if (!match) {
        return null;
    }
    const parsed = Number.parseFloat(match[1]);
    return Number.isFinite(parsed) ? parsed : null;
}

function parseVerticalAlignEx(svg: string): number {
    const match = /vertical-align:\s*([+-]?[\d.]+)ex/.exec(svg);
    if (!match) {
        return 0;
    }
    const parsed = Number.parseFloat(match[1]);
    return Number.isFinite(parsed) ? parsed : 0;
}
