"use strict";

const fs = require("node:fs");
const path = require("node:path");

const extensionId = "ms-kubernetes-tools.vscode-aks-tools";

function packageChecks(manifest, files) {
    const checks = [];
    const check = (name, passed, detail) => checks.push({ name, status: passed ? "passed" : "failed", detail });
    check("Extension identity", `${manifest.publisher}.${manifest.name}` === extensionId, extensionId);
    check("Extension version", typeof manifest.version === "string" && manifest.version.length > 0, manifest.version);
    const required = new Set(["package.json"]);
    if (typeof manifest.main === "string") {
        const entry = manifest.main.endsWith(".js") ? manifest.main : `${manifest.main}.js`;
        required.add(entry);
    } else {
        check("Desktop entry point", false, "The AKS extension must declare main.");
    }
    if (manifest.icon) {
        required.add(manifest.icon);
    }
    for (const contribution of ["chatAgents", "chatSkills"]) {
        for (const item of manifest.contributes?.[contribution] ?? []) {
            required.add(item.path);
        }
    }
    for (const file of required) {
        const normalized = typeof file === "string" ? path.posix.normalize(file.replaceAll("\\", "/")) : "";
        const safe = normalized && !normalized.startsWith("../") && !path.posix.isAbsolute(normalized);
        check(`Packaged file: ${file}`, Boolean(safe && files.has(normalized)), normalized);
    }
    check(
        "Packaged webview JavaScript",
        [...files].some((file) => /^webview-ui\/dist\/assets\/.+\.js$/.test(file)),
        "Checks presence only; does not render webviews.",
    );
    check(
        "Packaged webview CSS",
        [...files].some((file) => /^webview-ui\/dist\/assets\/.+\.css$/.test(file)),
        "Checks presence only; does not render webviews.",
    );
    return checks;
}

async function inspectVsix(file) {
    const yauzl = require("yauzl");
    return new Promise((resolve, reject) => {
        yauzl.open(file, { lazyEntries: true }, (error, zip) => {
            if (error) {
                reject(error);
                return;
            }
            const files = new Set();
            let manifest;
            const fail = (err) => {
                zip.close();
                reject(err);
            };
            zip.on("error", fail);
            zip.on("entry", (entry) => {
                if (entry.fileName.startsWith("extension/") && !entry.fileName.endsWith("/")) {
                    const relative = entry.fileName.slice("extension/".length);
                    if (files.has(relative)) {
                        fail(new Error(`Duplicate archive entry: ${entry.fileName}`));
                        return;
                    }
                    files.add(relative);
                }
                if (entry.fileName !== "extension/package.json") {
                    zip.readEntry();
                    return;
                }
                if (entry.uncompressedSize > 2 * 1024 * 1024) {
                    fail(new Error("VSIX manifest exceeds 2 MiB."));
                    return;
                }
                zip.openReadStream(entry, (streamError, stream) => {
                    if (streamError) {
                        fail(streamError);
                        return;
                    }
                    const chunks = [];
                    stream.on("error", fail);
                    stream.on("data", (chunk) => chunks.push(chunk));
                    stream.on("end", () => {
                        try {
                            manifest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                            if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
                                throw new Error("VSIX manifest must be an object.");
                            }
                            zip.readEntry();
                        } catch (parseError) {
                            fail(parseError);
                        }
                    });
                });
            });
            zip.on("end", () => {
                if (!manifest) {
                    reject(new Error("VSIX is missing extension/package.json."));
                } else {
                    resolve({ manifest, checks: packageChecks(manifest, files) });
                }
            });
            zip.readEntry();
        });
    });
}

async function runInstalledChecks(vscode, config) {
    const checks = [];
    const check = async (name, action) => {
        try {
            const detail = await action();
            checks.push({ name, status: "passed", detail });
            return true;
        } catch (error) {
            checks.push({ name, status: "failed", detail: error.message });
            return false;
        }
    };
    const extension = vscode.extensions.getExtension(extensionId);
    const installed = await check("Installed candidate identity", () => {
        if (!extension) {
            throw new Error(`${extensionId} was not installed.`);
        }
        const relative = path.relative(fs.realpathSync(config.extensionsDir), fs.realpathSync(extension.extensionPath));
        if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
            throw new Error(
                `Candidate was loaded outside the isolated extensions directory: ${extension.extensionPath}`,
            );
        }
        if (extension.packageJSON.version !== config.version) {
            throw new Error(`Expected ${config.version}, loaded ${extension.packageJSON.version}.`);
        }
        return extension.extensionPath;
    });
    if (!installed) {
        return checks;
    }
    await check("Extension activation", async () => {
        let timer;
        try {
            await Promise.race([
                extension.activate(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("Activation timed out after 60 seconds.")), 60_000);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
        if (!extension.isActive) {
            throw new Error("activate() completed but the extension is not active.");
        }
        return "Installed extension activated; no AKS commands were executed.";
    });
    const registered = new Set(await vscode.commands.getCommands(true));
    for (const { command } of extension.packageJSON.contributes?.commands ?? []) {
        await check(`Registered command: ${command}`, () => {
            if (!registered.has(command)) {
                throw new Error("Declared command has no registered handler.");
            }
            return "Handler exists; behavior has not been exercised.";
        });
    }
    return checks;
}

module.exports = { extensionId, inspectVsix, packageChecks, runInstalledChecks };
