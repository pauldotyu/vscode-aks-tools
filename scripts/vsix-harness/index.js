"use strict";

const fs = require("node:fs");
const { runInstalledChecks } = require("../lib/vsix-smoke");

exports.run = async function () {
    const vscode = require("vscode");
    const config = JSON.parse(fs.readFileSync(process.env.AKS_VSIX_CONFIG, "utf8"));
    const checks = await runInstalledChecks(vscode, config);
    fs.writeFileSync(
        config.hostReport,
        JSON.stringify(
            {
                vscodeVersion: vscode.version,
                extensions: vscode.extensions.all.map((extension) => ({
                    id: extension.id,
                    version: extension.packageJSON.version,
                })),
                checks,
            },
            null,
            2,
        ),
    );
    if (checks.some((check) => check.status === "failed")) {
        throw new Error(`VSIX smoke checks failed. See ${config.hostReport}`);
    }
};
