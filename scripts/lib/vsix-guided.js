"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function readTerraformOutputs(file) {
    const outputs = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const get = (name) => outputs[name]?.value;
    const environment = {
        subscriptionId: get("subscription_id"),
        resourceGroup: get("resource_group_name"),
        clusterName: get("aks_cluster_name"),
        clusterId: get("aks_cluster_id"),
        acrName: get("acr_name") ?? null,
        acrLoginServer: get("acr_login_server") ?? null,
    };
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(environment.subscriptionId ?? "")) {
        throw new Error("Terraform output subscription_id must be a subscription UUID.");
    }
    if (!/^[\w().-]{1,90}$/.test(environment.resourceGroup ?? "")) {
        throw new Error("Terraform output resource_group_name is missing or invalid.");
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(environment.clusterName ?? "")) {
        throw new Error("Terraform output aks_cluster_name is missing or invalid.");
    }
    const expectedId = `/subscriptions/${environment.subscriptionId}/resourceGroups/${environment.resourceGroup}/providers/Microsoft.ContainerService/managedClusters/${environment.clusterName}`;
    if (typeof environment.clusterId !== "string" || environment.clusterId.toLowerCase() !== expectedId.toLowerCase()) {
        throw new Error("Terraform output aks_cluster_id does not match the subscription, resource group and cluster.");
    }
    if (environment.acrName !== null && !/^[a-z0-9]{5,50}$/i.test(environment.acrName)) {
        throw new Error("Terraform output acr_name is invalid.");
    }
    return environment;
}

function azureInvocation() {
    if (process.platform !== "win32") {
        return { executable: "az", prefix: [] };
    }
    // The official Windows Azure CLI uses its bundled Python, not a directly spawnable az.cmd.
    for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
        if (fs.existsSync(path.join(directory, "az.cmd"))) {
            const python = path.resolve(directory, "..", "python.exe");
            if (fs.existsSync(python)) {
                return { executable: python, prefix: ["-IBm", "azure.cli"] };
            }
        }
    }
    throw new Error(
        "Azure CLI not found. On Windows install the official Azure CLI and add its wbin directory to PATH.",
    );
}

function azureJson(args) {
    const { executable, prefix } = azureInvocation();
    const result = spawnSync(executable, [...prefix, ...args, "--output", "json", "--only-show-errors"], {
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, AZURE_CORE_COLLECT_TELEMETRY: "no" },
    });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(`az ${args.join(" ")} failed: ${result.stderr}`);
    }
    return JSON.parse(result.stdout);
}

function preflight(environment, query = azureJson) {
    const account = query(["account", "show", "--subscription", environment.subscriptionId]);
    if (account.id?.toLowerCase() !== environment.subscriptionId.toLowerCase() || account.state !== "Enabled") {
        throw new Error("Azure subscription is not enabled or does not match the fixture.");
    }
    const cluster = query([
        "aks",
        "show",
        "--subscription",
        environment.subscriptionId,
        "--resource-group",
        environment.resourceGroup,
        "--name",
        environment.clusterName,
    ]);
    if (
        cluster.id?.toLowerCase() !== environment.clusterId.toLowerCase() ||
        cluster.provisioningState !== "Succeeded"
    ) {
        throw new Error("AKS identity does not match the fixture or provisioning has not succeeded.");
    }
    if (cluster.powerState?.code !== "Running") {
        throw new Error("AKS is not running.");
    }
    let acr = null;
    if (environment.acrName) {
        acr = query([
            "acr",
            "show",
            "--subscription",
            environment.subscriptionId,
            "--resource-group",
            environment.resourceGroup,
            "--name",
            environment.acrName,
        ]);
        if (acr.provisioningState !== "Succeeded") {
            throw new Error("ACR provisioning has not succeeded.");
        }
        if (acr.loginServer !== environment.acrLoginServer) {
            throw new Error("ACR login server does not match the Terraform outputs.");
        }
    }
    return {
        subscriptionId: account.id,
        tenantId: account.tenantId,
        clusterId: cluster.id,
        kubernetesVersion: cluster.kubernetesVersion,
        acrLoginServer: acr?.loginServer ?? null,
    };
}

function manualScenarios() {
    return [
        {
            id: "connect",
            steps: "Sign in using the extension, select the fixture subscription, discover the cluster, then merge/save its kubeconfig through the extension.",
            expected:
                "Only the intended subscription/cluster is selected; access succeeds. Inspect kubectl config current-context before continuing.",
        },
        {
            id: "cluster-info",
            steps: "Use the extension's Run Kubectl Commands action to run cluster-info (not a standalone terminal command).",
            expected: "The API server responds for the fixture cluster; capture the extension output.",
        },
        {
            id: "get-nodes",
            steps: "Use the extension's Run Kubectl Commands action to run get nodes.",
            expected: "At least one node is Ready; node count matches the fixture.",
        },
        {
            id: "get-namespaces",
            steps: "Use the extension's Run Kubectl Commands action to run get namespaces.",
            expected: "default, kube-system and kube-public are listed without authentication errors.",
        },
        {
            id: "cluster-properties",
            steps: "Open Show Properties from the cluster menu.",
            expected: "The webview renders; cluster name, location, state and Kubernetes version match Azure.",
        },
        {
            id: "dockerfile",
            steps: "Use the extension's Dockerfile generation flow on the sample app. Record the command/agent used and inspect the generated Dockerfile.",
            expected:
                "Build context and COPY paths resolve server.js; the app listens on port 3000. No secrets are embedded. If building, record the actual build result separately.",
        },
        {
            id: "kubernetes-manifests",
            steps: "Use the extension to generate Kubernetes manifests for the sample app; inspect them without applying yet.",
            expected:
                "Image points to the intended registry/repository/tag; container and Service ports target 3000. Namespace, probes and resources are suitable for the fixture.",
        },
        {
            id: "github-workflow",
            steps: "In a disposable GitHub repository, use the extension to generate a build/deploy workflow. Review before pushing or granting permissions.",
            expected:
                "Workflow parses and uses the intended ACR, AKS, build context and identity. No credentials in files. Record whether a workflow run was actually exercised.",
        },
        {
            id: "deploy-and-health",
            steps: "Only after reviewing generated artifacts, build/push and deploy into a dedicated test namespace using the extension's deployment flow.",
            expected:
                "Rollout succeeds, image pulls from ACR and an HTTP request to /healthz returns status ok. Record image digest, namespace and deployment evidence.",
        },
        {
            id: "cancel-and-errors",
            steps: "Cancel a generation or selection flow, then try a read-only operation with an invalid cluster/context.",
            expected:
                "Cancellation causes no unexpected mutations; failures produce actionable messages rather than hanging or claiming success.",
        },
    ].map((scenario) => ({ ...scenario, status: "not_run", evidence: "", notes: "" }));
}

function summarizeManual(results) {
    const expected = manualScenarios().map((scenario) => scenario.id);
    const statuses = new Set(["not_run", "passed", "failed", "blocked", "skipped"]);
    if (!Array.isArray(results) || results.length !== expected.length) {
        throw new Error("Manual results must contain every guided scenario exactly once.");
    }
    const ids = new Set();
    for (const result of results) {
        if (!expected.includes(result.id) || ids.has(result.id) || !statuses.has(result.status)) {
            throw new Error(`Invalid or duplicate manual scenario: ${result.id}`);
        }
        if (result.status === "passed" && (typeof result.evidence !== "string" || !result.evidence.trim())) {
            throw new Error(`Passed scenario ${result.id} requires evidence.`);
        }
        ids.add(result.id);
    }
    return {
        status: results.some((result) => result.status === "failed")
            ? "failed"
            : results.every((result) => result.status === "passed")
              ? "passed"
              : "manual-pending",
        counts: Object.fromEntries(
            [...statuses].map((status) => [status, results.filter((r) => r.status === status).length]),
        ),
    };
}

module.exports = { readTerraformOutputs, preflight, manualScenarios, summarizeManual };
