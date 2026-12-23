import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

// Configuration
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(CURRENT_DIR, "..");
const ENTRY_FILE = path.join(PROJECT_ROOT, "src", "extension.ts");
const OUTPUT_FILE = path.join(PROJECT_ROOT, "dist", "extension.js");
const LOG_FILE = path.join(PROJECT_ROOT, "logs", "build.log");

// Function definitions
function appendLog(stage, target, progress, result) {
    const timestamp = new Date().toISOString();
    const line = `[${timestamp}] [${stage}] target=${target} | progress=${progress} | result=${result}`;
    console.log(line);
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `${line}\n`, "utf8");
}

async function bundleExtension() {
    appendLog("BUILD", ENTRY_FILE, "1/2 starting esbuild bundle", "in_progress");

    const buildResult = await esbuild.build({
        entryPoints: [ENTRY_FILE],
        bundle: true,
        outfile: OUTPUT_FILE,
        external: ["vscode"],
        format: "cjs",
        platform: "node",
        target: "node18",
        sourcemap: true,
        minify: false,
        logLevel: "silent"
    });

    const warningsCount = buildResult.warnings.length;
    const errorsCount = buildResult.errors.length;
    if (errorsCount > 0) {
        appendLog("BUILD", OUTPUT_FILE, "2/2 bundle finished", `failed (errors=${errorsCount})`);
        for (const err of buildResult.errors) {
            console.error(err.text);
        }
        process.exitCode = 1;
        return;
    }

    const stats = fs.statSync(OUTPUT_FILE);
    appendLog(
        "BUILD",
        OUTPUT_FILE,
        "2/2 bundle finished",
        `success (size=${stats.size} bytes, warnings=${warningsCount})`
    );
}

// Main function
async function main() {
    try {
        await bundleExtension();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        appendLog("BUILD", ENTRY_FILE, "aborted", `error: ${message}`);
        process.exitCode = 1;
    }
}

// Standard entry point
main();
