"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { extensionId, inspectVsix, packageChecks, runInstalledChecks } = require("./vsix-smoke");
const { preflight, manualScenarios, summarizeManual, readTerraformOutputs } = require("./vsix-guided");

const manifest = {
    publisher: "ms-kubernetes-tools",
    name: "vscode-aks-tools",
    version: "2.7.0",
    main: "./dist/extension",
    contributes: {
        commands: [{ command: "aks.example" }],
        chatSkills: [{ path: "./skills/example/SKILL.md" }],
    },
};

describe("VSIX package checks", () => {
    const files = [
        "package.json",
        "dist/extension.js",
        "skills/example/SKILL.md",
        "webview-ui/dist/assets/index.js",
        "webview-ui/dist/assets/index.css",
    ];

    it("checks candidate assets and extensionless desktop entry points", () => {
        assert.ok(packageChecks(manifest, new Set(files)).every((check) => check.status === "passed"));
        const checks = packageChecks(manifest, new Set(files.filter((file) => !file.endsWith("SKILL.md"))));
        assert.equal(checks.find((check) => check.name.includes("SKILL.md")).status, "failed");
    });

    it("rejects a different extension and an escaping entry point", () => {
        const checks = packageChecks({ ...manifest, name: "other", main: "../escape" }, new Set(files));
        assert.equal(checks.find((check) => check.name === "Extension identity").status, "failed");
        assert.equal(checks.find((check) => check.name.includes("../escape")).status, "failed");
    });

    it("rejects corrupt archives rather than returning an empty successful inspection", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "aks-archive-test-"));
        try {
            const archive = path.join(root, "bad.vsix");
            fs.writeFileSync(archive, "not a ZIP archive");
            await assert.rejects(inspectVsix(archive));
            fs.writeFileSync(archive, Buffer.from("504b0506000000000000000000000000000000000000", "hex"));
            await assert.rejects(inspectVsix(archive), /missing extension\/package.json/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("Installed VSIX smoke checks", () => {
    let root;
    let extension;
    let vscode;
    let config;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "aks-vsix-test-"));
        const extensionsDir = path.join(root, "extensions");
        const candidateDir = path.join(extensionsDir, "candidate");
        fs.mkdirSync(candidateDir, { recursive: true });
        extension = {
            extensionPath: candidateDir,
            packageJSON: manifest,
            isActive: false,
            activate: async () => {
                extension.isActive = true;
            },
        };
        vscode = {
            extensions: { getExtension: (id) => (id === extensionId ? extension : undefined) },
            commands: { getCommands: async () => ["aks.example"] },
        };
        config = { extensionsDir, version: manifest.version };
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it("activates the installed candidate and checks handlers without executing commands", async () => {
        const checks = await runInstalledChecks(vscode, config);
        assert.ok(checks.every((check) => check.status === "passed"));
        assert.ok(extension.isActive);
    });

    it("refuses a source checkout even if the version matches", async () => {
        extension.extensionPath = root;
        const checks = await runInstalledChecks(vscode, config);
        assert.equal(checks.length, 1);
        assert.equal(checks[0].status, "failed");
        assert.equal(extension.isActive, false);
    });

    it("reports missing handlers and activation errors as failures", async () => {
        vscode.commands.getCommands = async () => [];
        extension.activate = async () => {
            throw new Error("Broken bundle");
        };
        const checks = await runInstalledChecks(vscode, config);
        assert.equal(checks.find((check) => check.name === "Extension activation").status, "failed");
        assert.equal(checks.find((check) => check.name.includes("aks.example")).status, "failed");
    });

    it("rejects the wrong installed version before activation", async () => {
        config.version = "0.0.0";
        const checks = await runInstalledChecks(vscode, config);
        assert.equal(checks[0].status, "failed");
        assert.equal(extension.isActive, false);
    });
});

describe("Guided live acceptance", () => {
    const environment = {
        subscriptionId: "11111111-1111-1111-1111-111111111111",
        resourceGroup: "fixture-vsix-test",
        clusterName: "fixture-aks",
        clusterId:
            "/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/fixture-vsix-test/providers/Microsoft.ContainerService/managedClusters/fixture-aks",
        acrName: "fixtureacr",
        acrLoginServer: "fixtureacr.azurecr.io",
    };

    it("uses only read-only, explicitly scoped Azure queries", () => {
        const calls = [];
        const query = (args) => {
            calls.push(args);
            if (args[0] === "account") {
                return { id: environment.subscriptionId, state: "Enabled", tenantId: "tenant" };
            }
            if (args[0] === "aks") {
                return { id: environment.clusterId, provisioningState: "Succeeded", powerState: { code: "Running" } };
            }
            return { provisioningState: "Succeeded", loginServer: environment.acrLoginServer };
        };
        assert.equal(preflight(environment, query).acrLoginServer, environment.acrLoginServer);
        assert.deepEqual(
            calls.map((args) => args.slice(0, 2)),
            [
                ["account", "show"],
                ["aks", "show"],
                ["acr", "show"],
            ],
        );
        assert.ok(calls.every((args) => args.includes(environment.subscriptionId)));
    });

    it("blocks stopped or incompletely provisioned clusters", () => {
        assert.throws(
            () =>
                preflight(environment, (args) =>
                    args[0] === "account"
                        ? { id: environment.subscriptionId, state: "Enabled" }
                        : { id: environment.clusterId, provisioningState: "Updating" },
                ),
            /provisioning/,
        );
    });

    it("validates Terraform output identity rather than accepting a mismatched cluster ID", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "aks-outputs-test-"));
        const file = path.join(root, "outputs.json");
        const outputs = {
            subscription_id: { value: environment.subscriptionId },
            resource_group_name: { value: environment.resourceGroup },
            aks_cluster_name: { value: environment.clusterName },
            aks_cluster_id: { value: environment.clusterId },
        };
        try {
            fs.writeFileSync(file, `\uFEFF${JSON.stringify(outputs)}`);
            assert.equal(readTerraformOutputs(file).acrName, null);
            outputs.aks_cluster_id.value = `${environment.clusterId}-other`;
            fs.writeFileSync(file, JSON.stringify(outputs));
            assert.throws(() => readTerraformOutputs(file), /does not match/);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it("never counts untested, skipped or blocked scenarios as successful acceptance", () => {
        const results = manualScenarios();
        assert.equal(summarizeManual(results).status, "manual-pending");
        for (const result of results) {
            result.status = "passed";
            result.evidence = "Recorded extension output";
        }
        assert.equal(summarizeManual(results).status, "passed");
        for (const status of ["skipped", "blocked", "not_run", "failed"]) {
            results[0].status = status;
            assert.equal(summarizeManual(results).status, status === "failed" ? "failed" : "manual-pending");
        }
    });

    it("rejects fabricated completion by missing scenarios, duplicates or evidence-free passes", () => {
        const results = manualScenarios();
        assert.throws(() => summarizeManual(results.slice(1)), /every guided scenario/);
        results[1].id = results[0].id;
        assert.throws(() => summarizeManual(results), /duplicate/);
        const withoutEvidence = manualScenarios();
        withoutEvidence[0].status = "passed";
        assert.throws(() => summarizeManual(withoutEvidence), /requires evidence/);
    });

    it("persists pending/failing report status and does not override failed smoke checks", function () {
        this.timeout(10_000);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "aks-report-test-"));
        const reportPath = path.join(root, "report.json");
        const resultsPath = path.join(root, "manual-results.json");
        const runner = path.resolve(__dirname, "..", "test-vsix.js");
        const report = { mode: "guided", checks: [{ name: "smoke", status: "passed" }] };
        try {
            fs.writeFileSync(reportPath, JSON.stringify(report));
            const results = manualScenarios();
            fs.writeFileSync(resultsPath, JSON.stringify(results));
            let result = spawnSync(process.execPath, [runner, "--report", root], { encoding: "utf8" });
            assert.equal(result.status, 2, result.stderr);
            assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "manual-pending");
            for (const scenario of results) {
                scenario.status = "passed";
                scenario.evidence = "Synthetic evidence for report test";
            }
            fs.writeFileSync(resultsPath, JSON.stringify(results));
            report.checks[0].status = "failed";
            fs.writeFileSync(reportPath, JSON.stringify(report));
            result = spawnSync(process.execPath, [runner, "--report", root], { encoding: "utf8" });
            assert.equal(result.status, 1, result.stderr);
            assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "failed");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
