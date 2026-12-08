"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { inspectVsix } = require("./lib/vsix-smoke");
const { readTerraformOutputs, preflight, manualScenarios, summarizeManual } = require("./lib/vsix-guided");

const help = `Usage: npm run test:vsix -- --vsix <file.vsix> [--vscode-version <version>] [--inspect-only]
       npm run test:vsix -- --vsix <file.vsix> --guided --terraform-outputs <outputs.json>
       npm run test:vsix -- --report <run-directory>

Runs packaged AKS extension smoke checks in a fresh VS Code profile.
Only run VSIX files you trust: activation executes their code with your user permissions.
--vscode-version defaults to 1.130.0 (the existing source test version).
--vscode-executable <path> uses an existing desktop VS Code binary instead of downloading.
--inspect-only checks archive contents without downloading VS Code or executing the extension.
--guided runs smoke checks, read-only Azure preflight and opens a sample workspace for manual testing.
--report summarizes edited manual-results.json; untested/skipped/blocked scenarios are not passes.
Exit codes: 0 = passed, 1 = failed, 2 = manual testing still pending.
Reports and isolated profiles are retained under .vscode-test/vsix-results/.
`;

function cliScript(executable) {
    const root = path.dirname(executable);
    const candidates = [
        path.join(root, "resources", "app", "out", "cli.js"),
        path.resolve(root, "..", "Resources", "app", "out", "cli.js"),
    ];
    if (process.platform === "win32") {
        for (const entry of fs.readdirSync(root)) {
            if (/^[a-f0-9]{10}$/.test(entry)) {
                candidates.push(path.join(root, entry, "resources", "app", "out", "cli.js"));
            }
        }
    }
    const script = candidates.find((candidate) => fs.existsSync(candidate));
    if (!script) {
        throw new Error(`Cannot locate VS Code CLI script for ${executable}.`);
    }
    return script;
}

function runCli(executable, args, extraEnv = {}) {
    const result = spawnSync(executable, [cliScript(executable), ...args], {
        env: { ...process.env, ...extraEnv, ELECTRON_RUN_AS_NODE: "1" },
        encoding: "utf8",
        timeout: 300_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
    });
    if (result.error) {
        throw result.error;
    }
    return result;
}

async function summarizeRun(directory) {
    const reportPath = path.resolve(directory, "report.json");
    const report = JSON.parse(await fsp.readFile(reportPath, "utf8"));
    if (report.mode !== "guided" || !Array.isArray(report.checks) || report.checks.length === 0) {
        throw new Error("This is not a guided run report.");
    }
    const manual = summarizeManual(
        JSON.parse(await fsp.readFile(path.join(path.dirname(reportPath), "manual-results.json"), "utf8")),
    );
    report.manual = manual;
    report.status = report.error || report.checks.some((check) => check.status !== "passed") ? "failed" : manual.status;
    report.updatedAt = new Date().toISOString();
    await fsp.writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(`${report.status.toUpperCase()}: ${JSON.stringify(manual.counts)}\nReport: ${reportPath}`);
    process.exitCode = report.status === "passed" ? 0 : report.status === "manual-pending" ? 2 : 1;
}

async function main() {
    const { values } = parseArgs({
        options: {
            vsix: { type: "string" },
            "vscode-version": { type: "string", default: "1.130.0" },
            "vscode-executable": { type: "string" },
            "inspect-only": { type: "boolean", default: false },
            guided: { type: "boolean", default: false },
            "terraform-outputs": { type: "string" },
            report: { type: "string" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (values.help) {
        console.log(help);
        return;
    }
    if (values.report) {
        if (values.vsix || values.guided || values["terraform-outputs"] || values["inspect-only"]) {
            throw new Error("--report cannot be combined with a new test run.");
        }
        await summarizeRun(values.report);
        return;
    }
    if (values.guided && (values["inspect-only"] || !values["terraform-outputs"])) {
        throw new Error("--guided requires --terraform-outputs and cannot be combined with --inspect-only.");
    }
    if (values["terraform-outputs"] && !values.guided) {
        throw new Error("--terraform-outputs requires --guided.");
    }
    if (!values.vsix) {
        throw new Error(`--vsix is required.\n${help}`);
    }
    const vsixPath = path.resolve(values.vsix);
    if (!fs.statSync(vsixPath).isFile() || path.extname(vsixPath).toLowerCase() !== ".vsix") {
        throw new Error("--vsix must point to a .vsix file.");
    }
    const resultsRoot = path.resolve(__dirname, "..", ".vscode-test", "vsix-results");
    await fsp.mkdir(resultsRoot, { recursive: true });
    const runDir = await fsp.mkdtemp(path.join(resultsRoot, "run-"));
    const report = {
        status: "failed",
        mode: values.guided ? "guided" : values["inspect-only"] ? "inspect-only" : "smoke",
        startedAt: new Date().toISOString(),
        platform: process.platform,
        architecture: process.arch,
        vsixPath,
        requestedVSCodeVersion: values["vscode-version"],
        vscodeExecutable: values["vscode-executable"] ? path.resolve(values["vscode-executable"]) : null,
        checks: [],
        limitations: [
            "Automated checks do not exercise command behavior, render webviews, authenticate, or access the Kubernetes API.",
            "Fresh install only; upgrade and UI regression testing require separate scenarios.",
            "Profile isolation is not a security sandbox.",
        ],
    };
    console.log(`Results: ${runDir}`);
    try {
        // Install this snapshot so the hash and tested bytes agree even if the input is replaced.
        const snapshot = path.join(runDir, "candidate.vsix");
        await fsp.copyFile(vsixPath, snapshot, fs.constants.COPYFILE_EXCL);
        const hash = createHash("sha256");
        for await (const chunk of fs.createReadStream(snapshot)) {
            hash.update(chunk);
        }
        report.sha256 = hash.digest("hex");
        const { manifest, checks } = await inspectVsix(snapshot);
        report.extensionVersion = manifest.version;
        report.checks.push(...checks);
        const commands = manifest.contributes?.commands ?? [];
        await fsp.writeFile(
            path.join(runDir, "command-checklist.md"),
            [
                "# Candidate command acceptance checklist",
                "",
                `VSIX SHA-256: ${report.sha256}`,
                "",
                "Registration checks do not prove functionality. Record prerequisites, steps, expected/actual",
                "results, evidence and cleanup for each command. Leave untested commands unchecked.",
                "Use disposable Azure resources; review side effects before executing any command.",
                "",
                ...commands.map(({ command, title }) => `- [ ] \`${command}\` (${title})`),
                "",
            ].join("\n"),
        );
        if (checks.some((check) => check.status === "failed")) {
            throw new Error("Packaged-file checks failed; candidate was not executed.");
        }
        let environment;
        if (values.guided) {
            environment = readTerraformOutputs(path.resolve(values["terraform-outputs"]));
            report.environment = preflight(environment);
            report.checks.push({
                name: "Read-only Azure resource preflight",
                status: "passed",
                detail: report.environment,
            });
        }
        if (!values["inspect-only"]) {
            const { downloadAndUnzipVSCode, runTests } = require("@vscode/test-electron");
            const vscodeExecutablePath = values["vscode-executable"]
                ? path.resolve(values["vscode-executable"])
                : await downloadAndUnzipVSCode(values["vscode-version"]);
            const extensionsDir = path.join(runDir, "extensions");
            const userDataDir = path.join(runDir, "user-data");
            const workspace = path.join(runDir, "workspace");
            const kubeconfig = path.join(runDir, "kubeconfig");
            await fsp.mkdir(path.join(userDataDir, "User"), { recursive: true });
            await fsp.mkdir(extensionsDir);
            await fsp.mkdir(workspace);
            await fsp.writeFile(kubeconfig, "");
            await fsp.writeFile(
                path.join(userDataDir, "User", "settings.json"),
                JSON.stringify({
                    "telemetry.telemetryLevel": "off",
                    "extensions.autoUpdate": false,
                    "extensions.autoCheckUpdates": false,
                    "update.mode": "none",
                    "workbench.enableExperiments": false,
                }),
            );
            const profileArgs = [`--extensions-dir=${extensionsDir}`, `--user-data-dir=${userDataDir}`];
            // Invoke cli.js directly under Electron's Node mode, avoiding cmd.exe quoting of user paths.
            const install = runCli(vscodeExecutablePath, [...profileArgs, "--install-extension", snapshot, "--force"], {
                KUBECONFIG: kubeconfig,
            });
            await fsp.writeFile(path.join(runDir, "install.log"), `${install.stdout ?? ""}\n${install.stderr ?? ""}`);
            if (install.status !== 0) {
                throw new Error(`VSIX installation failed (${install.status}); see install.log.`);
            }
            report.checks.push({ name: "VSIX installation", status: "passed" });
            const hostReport = path.join(runDir, "host-report.json");
            const configPath = path.join(runDir, "config.json");
            await fsp.writeFile(configPath, JSON.stringify({ extensionsDir, version: manifest.version, hostReport }));
            const output = fs.createWriteStream(path.join(runDir, "vscode.log"));
            try {
                await runTests({
                    vscodeExecutablePath,
                    extensionDevelopmentPath: path.join(__dirname, "vsix-harness"),
                    extensionTestsPath: path.join(__dirname, "vsix-harness", "index.js"),
                    extensionTestsEnv: {
                        AKS_VSIX_CONFIG: configPath,
                        KUBECONFIG: kubeconfig,
                        ELECTRON_RUN_AS_NODE: undefined,
                    },
                    launchArgs: [workspace, ...profileArgs, "--disable-updates", "--skip-welcome"],
                    stdout: output,
                    stderr: output,
                });
            } finally {
                await new Promise((resolve, reject) => {
                    output.on("error", reject);
                    output.end(resolve);
                });
                if (fs.existsSync(hostReport)) {
                    const host = JSON.parse(await fsp.readFile(hostReport, "utf8"));
                    report.vscodeVersion = host.vscodeVersion;
                    report.extensions = host.extensions;
                    report.checks.push(...host.checks);
                }
            }
            if (!fs.existsSync(hostReport)) {
                throw new Error("VS Code exited without a host report; smoke checks did not complete.");
            }
            if (report.checks.some((check) => check.status === "failed")) {
                throw new Error("Smoke checks failed; guided testing was not opened.");
            }
            if (values.guided) {
                await fsp.cp(path.join(__dirname, "vsix-fixture", "app"), workspace, { recursive: true });
                const scenarios = manualScenarios();
                await fsp.writeFile(path.join(runDir, "manual-results.json"), JSON.stringify(scenarios, null, 2));
                const guidePath = path.join(workspace, "ACCEPTANCE.md");
                await fsp.writeFile(
                    guidePath,
                    [
                        "# Guided VSIX acceptance run",
                        "",
                        `Candidate: ${manifest.version} | SHA-256: ${report.sha256}`,
                        `Subscription: ${environment.subscriptionId}`,
                        `Resource group: ${environment.resourceGroup}`,
                        `Cluster: ${environment.clusterName}`,
                        `Registry: ${environment.acrLoginServer ?? "(not provisioned; registry scenarios may be blocked)"}`,
                        "",
                        "This workspace contains a dependency-free Node HTTP app: npm start, port 3000, GET /healthz.",
                        "Generate Dockerfile, Kubernetes manifests and workflows using the installed extension, not by hand.",
                        "Use a disposable GitHub repository for GitHub integration; no remote or credentials are configured.",
                        "GitHub/Copilot-dependent flows may require additional extensions and access; record those versions.",
                        "",
                        "## Results",
                        "",
                        `Edit status/evidence/notes in: ${path.join(runDir, "manual-results.json")}`,
                        "Statuses: not_run, passed, failed, blocked, skipped. Passed requires evidence (log path, screenshot path, or notes).",
                        "Capture screenshots manually. No UI screenshots or live command results are collected automatically.",
                        `Then, from the extension repository: npm run test:vsix -- --report "${runDir}"`,
                        "Skipped/blocked/untested scenarios keep the run pending; they are never silently counted as passes.",
                        "",
                        "## Safety",
                        "",
                        "Isolated VS Code settings are NOT a sandbox. Azure/GitHub credentials and kubeconfig may be shared.",
                        `The opened window inherits an isolated KUBECONFIG: ${kubeconfig}`,
                        "Verify the context before every mutation. Tools or extensions that ignore KUBECONFIG can still affect your default config.",
                        "Azure preflight only reads resource metadata. Terraform apply/destroy, image builds, pushes, workflow",
                        "runs and deployment are manual and may incur costs. Never use production resources.",
                        "",
                        ...scenarios.flatMap((scenario) => [
                            `## ${scenario.id}`,
                            "",
                            scenario.steps,
                            "",
                            `Expected: ${scenario.expected}`,
                            "",
                        ]),
                        "## Teardown",
                        "",
                        "Remove any disposable GitHub repositories, workflows, secrets and role assignments you created outside Terraform.",
                        "Destroy the fixture using the same Terraform directory and variables. Confirm deletion in Azure.",
                        "Keep reports/evidence as needed, then delete this run directory (it includes the VSIX snapshot, profile and app).",
                        "",
                    ].join("\n"),
                );
                const open = runCli(vscodeExecutablePath, [...profileArgs, "--new-window", workspace, guidePath], {
                    KUBECONFIG: kubeconfig,
                });
                await fsp.writeFile(path.join(runDir, "open.log"), `${open.stdout ?? ""}\n${open.stderr ?? ""}`);
                if (open.status !== 0) {
                    throw new Error(`Could not open the guided workspace (${open.status}); see open.log.`);
                }
                report.manual = summarizeManual(scenarios);
            }
        }
        report.status = report.checks.some((check) => check.status === "failed")
            ? "failed"
            : values.guided
              ? "manual-pending"
              : "passed";
    } catch (error) {
        report.error = error.stack ?? String(error);
        console.error(error.message);
    } finally {
        report.finishedAt = new Date().toISOString();
        await fsp.writeFile(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
        console.log(
            `${report.status.toUpperCase()}: ${report.checks.filter((c) => c.status === "passed").length}/${report.checks.length} checks passed (${report.mode}).`,
        );
        console.log(`Report: ${path.join(runDir, "report.json")}`);
    }
    process.exitCode = report.status === "passed" ? 0 : report.status === "manual-pending" ? 2 : 1;
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
