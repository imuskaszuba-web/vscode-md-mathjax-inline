import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

// Configuration
const LOG_CHANNEL_NAME = "Markdown MathJax Inline";
const LOG_FILE_NAME = "extension.log";
const LOG_BACKUP_NAME = "extension.log.bak";
const FLUSH_INTERVAL_MS = 5000;
const MAX_BUFFERED_LINES = 50;
const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;

// Function definitions
export interface ExtensionLogger {
    log(target: string, progress: string, result: string): void;
    dispose(): void;
}

function rotateIfOversized(logFile: string, backupFile: string): void {
    try {
        if (!fs.existsSync(logFile)) {
            return;
        }
        const stats = fs.statSync(logFile);
        if (stats.size >= MAX_LOG_FILE_BYTES) {
            fs.renameSync(logFile, backupFile);
        }
    } catch {
        // Ignore rotation failures.
    }
}

export function createExtensionLogger(logDirPath: string): ExtensionLogger {
    const channel = vscode.window.createOutputChannel(LOG_CHANNEL_NAME);
    let resolvedLogFile: string | null = null;
    let resolvedBackupFile: string | null = null;
    let pendingLines: string[] = [];
    let flushTimer: NodeJS.Timeout | undefined;
    let isFlushing = false;

    try {
        fs.mkdirSync(logDirPath, { recursive: true });
        resolvedLogFile = path.join(logDirPath, LOG_FILE_NAME);
        resolvedBackupFile = path.join(logDirPath, LOG_BACKUP_NAME);
    } catch {
        resolvedLogFile = null;
        resolvedBackupFile = null;
    }

    async function flushAsync(): Promise<void> {
        if (isFlushing || !resolvedLogFile || pendingLines.length === 0) {
            return;
        }
        isFlushing = true;
        const batch = pendingLines.join("\n") + "\n";
        pendingLines = [];

        try {
            if (resolvedBackupFile) {
                rotateIfOversized(resolvedLogFile, resolvedBackupFile);
            }
            await fs.promises.appendFile(resolvedLogFile, batch, "utf8");
        } catch {
            // Ignore file I/O errors so rendering is never interrupted.
        } finally {
            isFlushing = false;
        }
    }

    function flushSync(): void {
        if (!resolvedLogFile || pendingLines.length === 0) {
            return;
        }
        const batch = pendingLines.join("\n") + "\n";
        pendingLines = [];
        try {
            if (resolvedBackupFile) {
                rotateIfOversized(resolvedLogFile, resolvedBackupFile);
            }
            fs.appendFileSync(resolvedLogFile, batch, "utf8");
        } catch {
            // Ignore file I/O errors during shutdown.
        }
    }

    function scheduleFlush(): void {
        if (pendingLines.length >= MAX_BUFFERED_LINES) {
            if (flushTimer) {
                clearTimeout(flushTimer);
                flushTimer = undefined;
            }
            void flushAsync();
            return;
        }

        if (!flushTimer) {
            flushTimer = setTimeout(() => {
                flushTimer = undefined;
                void flushAsync();
            }, FLUSH_INTERVAL_MS);
        }
    }

    return {
        log(target: string, progress: string, result: string): void {
            const timestamp = new Date().toISOString();
            const line = `[${timestamp}] target=${target} | progress=${progress} | result=${result}`;
            channel.appendLine(line);
            if (resolvedLogFile) {
                pendingLines.push(line);
                scheduleFlush();
            }
        },
        dispose(): void {
            if (flushTimer) {
                clearTimeout(flushTimer);
                flushTimer = undefined;
            }
            flushSync();
            channel.dispose();
        }
    };
}
