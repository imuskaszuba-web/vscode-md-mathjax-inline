import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";

// Configuration
const MAX_CACHE_ENTRIES = 500;
const BASE_EX_IN_PX = 8.2;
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
        // fontCache: "local" embeds a self-contained <defs> per SVG while avoiding repeated glyph paths.
        const svgOutput = new SVG({ fontCache: "local" });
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
        maxHeightPx: number | null
    ): RenderResult | null {
        const capTag = maxHeightPx === null ? "F" : `C${Math.round(maxHeightPx)}`;
        const cacheKey = `${display ? "D" : "I"}|${color}|${scale.toFixed(2)}|${capTag}|${tex}`;
        const cached = this.cache.get(cacheKey);
        if (cached) {
            return cached;
        }

        try {
            const node = this.mathDocument.convert(tex, { display });
            const containerHtml = this.adaptor.innerHTML(node);
            // Use greedy match so formulas with nested <svg> elements (e.g. \tag, \left|\frac{}{}\right|)
            // are captured up to the outermost closing </svg> rather than truncated at the first inner </svg>.
            const svgMatch = /<svg[\s\S]*<\/svg>/.exec(containerHtml);
            if (!svgMatch) {
                return null;
            }

            let svgMarkup = svgMatch[0];
            // Bail out silently when MathJax emits an merror node for incomplete/invalid TeX.
            if (svgMarkup.includes('data-mml-node="merror"')) {
                return null;
            }

            const openTagMatch = /^<svg[^>]*>/.exec(svgMarkup);
            if (!openTagMatch) {
                return null;
            }
            const originalOpenTag = openTagMatch[0];

            // For tagged equations (\tag{...}), MathJax sets width="100%" and puts real width in style="min-width: Xex".
            const widthEx =
                parseExAttribute(originalOpenTag, "width") ??
                parseMinWidthEx(originalOpenTag) ??
                2;
            const heightEx = parseExAttribute(originalOpenTag, "height") ?? 1.8;
            const verticalAlignEx = parseVerticalAlignEx(originalOpenTag);

            let heightPx = Math.max(MIN_SVG_HEIGHT_PX, heightEx * BASE_EX_IN_PX * scale);
            let widthPx = Math.max(MIN_SVG_HEIGHT_PX * 0.5, widthEx * BASE_EX_IN_PX * scale);
            let verticalAlignPx = verticalAlignEx * BASE_EX_IN_PX * scale;

            if (maxHeightPx !== null && heightPx > maxHeightPx) {
                const ratio = maxHeightPx / heightPx;
                heightPx = maxHeightPx;
                widthPx = widthPx * ratio;
                verticalAlignPx = verticalAlignPx * ratio;
            }

            const roundedWidth = Number(widthPx.toFixed(1));
            const roundedHeight = Number(heightPx.toFixed(1));
            const roundedVerticalAlign = Number(verticalAlignPx.toFixed(1));

            let updatedOpenTag = originalOpenTag
                .replace(/\bwidth="[^"]*"/, `width="${roundedWidth}px"`)
                .replace(/\bheight="[^"]*"/, `height="${roundedHeight}px"`);

            if (!updatedOpenTag.includes("xmlns=")) {
                updatedOpenTag = updatedOpenTag.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
            }
            if (svgMarkup.includes("xlink:href") && !updatedOpenTag.includes("xmlns:xlink=")) {
                updatedOpenTag = updatedOpenTag.replace("<svg", '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
            }

            svgMarkup = (updatedOpenTag + svgMarkup.slice(originalOpenTag.length)).replace(
                /currentColor/g,
                color
            );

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

function parseExAttribute(openTag: string, attrName: "width" | "height"): number | null {
    const pattern = new RegExp(`\\b${attrName}="([\\d.]+)ex"`);
    const match = pattern.exec(openTag);
    if (!match) {
        return null;
    }
    const parsed = Number.parseFloat(match[1]);
    return Number.isFinite(parsed) ? parsed : null;
}

function parseMinWidthEx(openTag: string): number | null {
    const match = /min-width:\s*([\d.]+)ex/.exec(openTag);
    if (!match) {
        return null;
    }
    const parsed = Number.parseFloat(match[1]);
    return Number.isFinite(parsed) ? parsed : null;
}

function parseVerticalAlignEx(openTag: string): number {
    const match = /vertical-align:\s*([+-]?[\d.]+)ex/.exec(openTag);
    if (!match) {
        return 0;
    }
    const parsed = Number.parseFloat(match[1]);
    return Number.isFinite(parsed) ? parsed : 0;
}
