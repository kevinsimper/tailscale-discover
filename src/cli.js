#!/usr/bin/env node

import {
  mapConcurrent,
  parseJsonOutput,
  parseServeConfig,
  parseStatus,
  probeUrl,
  runCommand,
  runTailscale,
} from "./discovery.js";

const HELP = `tailscale-discover - discover Tailscale Serve endpoints

Usage:
  tailscale-discover [options] [node]

Options:
  --json               Output machine-readable JSON
  --include-self       Also inspect this node
  --user <name>        SSH user for remote nodes
  --transport <type>   tailscale (default) or openssh
  --no-probe           Disable HTTPS probing when SSH inspection fails
  --timeout <seconds>  Timeout per node (default: 8)
  --concurrency <n>    Simultaneous SSH queries (default: 4)
  --all                Try offline nodes too
  --verbose            Show nodes that could not be inspected
  -h, --help           Show this help

The openssh transport uses your normal SSH configuration over the tailnet. Backend
proxy targets are never printed.`;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }

  const status = parseStatus(parseJsonOutput(await runTailscale(["status", "--json"], options)));
  let nodes = status.peers;
  if (options.includeSelf && status.self) nodes.push(status.self);
  if (!options.all) nodes = nodes.filter((node) => node.online);
  if (options.node) {
    nodes = nodes.filter((node) =>
      [node.hostname, node.dnsName, ...node.ips].some((name) => name === options.node),
    );
  }

  if (options.node && nodes.length === 0) {
    throw new Error(`node not found or offline: ${options.node}`);
  }

  const inspected = await mapConcurrent(nodes, options.concurrency, async (node) => {
    let error;
    try {
      const output = node.self
        ? await runTailscale(["serve", "status", "--json"], options)
        : await inspectRemote(node, options);
      return { node, endpoints: parseServeConfig(parseJsonOutput(output), node) };
    } catch (sshError) {
      error = explainSshError(sshError.message, options.transport);
    }

    if (options.probe && node.dnsName) {
      const url = `https://${node.dnsName}/`;
      try {
        const { status } = await probeUrl(url, options);
        return {
          node,
          endpoints: [{
            node: node.hostname,
            service: undefined,
            type: "HTTPS",
            url,
            public: false,
            source: "probe",
            status,
          }],
          error,
        };
      } catch {
        // An unsuccessful probe adds no useful detail beyond the SSH error.
      }
    }
    return { node, endpoints: [], error };
  });

  const endpoints = inspected.flatMap((item) => item.endpoints);
  const errors = inspected
    .filter((item) => item.error && item.endpoints.length === 0)
    .map((item) => ({ node: item.node.hostname, error: item.error }));
  const warnings = inspected
    .filter((item) => item.error && item.endpoints.length > 0)
    .map((item) => ({ node: item.node.hostname, warning: item.error }));

  if (options.json) {
    console.log(JSON.stringify({ endpoints, warnings, errors }, null, 2));
    return;
  }

  printTable(endpoints);
  if (options.verbose && errors.length) {
    console.error("\nCould not inspect:");
    for (const error of errors) console.error(`  ${error.node}: ${error.error}`);
  }
  if (options.verbose && warnings.length) {
    console.error("\nPartial discovery:");
    for (const warning of warnings) console.error(`  ${warning.node}: ${warning.warning}`);
  }
  if (!endpoints.length) {
    console.error(errors.length ? "No endpoints found on inspectable nodes." : "No Serve endpoints found.");
  }
}

function parseArgs(args) {
  const options = {
    timeoutMs: 8000,
    concurrency: 4,
    all: false,
    includeSelf: false,
    json: false,
    verbose: false,
    transport: "tailscale",
    probe: true,
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--include-self") options.includeSelf = true;
    else if (arg === "--all") options.all = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--no-probe") options.probe = false;
    else if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--user") options.user = requireValue(args, ++index, arg);
    else if (arg === "--transport") options.transport = requireTransport(requireValue(args, ++index, arg));
    else if (arg === "--timeout") options.timeoutMs = positiveNumber(requireValue(args, ++index, arg), arg) * 1000;
    else if (arg === "--concurrency") options.concurrency = positiveNumber(requireValue(args, ++index, arg), arg);
    else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
    else if (options.node) throw new Error("only one node filter may be specified");
    else options.node = arg.replace(/\.$/, "");
  }
  return options;
}

async function inspectRemote(node, options) {
  const destination = `${options.user ? `${options.user}@` : ""}${node.dnsName}`;
  const command = ["tailscale", "serve", "status", "--json"];
  if (options.transport === "openssh") {
    return runCommand(
      "ssh",
      ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${Math.ceil(options.timeoutMs / 1000)}`, destination, ...command],
      options,
    );
  }
  return runTailscale(["ssh", destination, ...command], options);
}

function explainSshError(message, transport) {
  if (
    transport === "tailscale" &&
    (message.includes("No ED25519 host key is known") || message.includes("Host key verification failed"))
  ) {
    return "node does not advertise a trusted Tailscale SSH host key; enable Tailscale SSH or use --transport openssh";
  }
  return message;
}

function requireValue(args, index, option) {
  if (!args[index]) throw new Error(`${option} requires a value`);
  return args[index];
}

function positiveNumber(value, option) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`${option} must be a positive integer`);
  return number;
}

function requireTransport(value) {
  if (value !== "tailscale" && value !== "openssh") {
    throw new Error("--transport must be tailscale or openssh");
  }
  return value;
}

function printTable(endpoints) {
  if (!endpoints.length) return;
  const rows = endpoints.map((endpoint) => [
    endpoint.node,
    endpoint.service ?? "-",
    endpoint.type,
    endpoint.source,
    endpoint.public ? "public" : "tailnet",
    endpoint.url,
  ]);
  const headers = ["NODE", "SERVICE", "TYPE", "SOURCE", "ACCESS", "URL"];
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => String(row[column]).length)),
  );
  console.log(headers.map((header, index) => header.padEnd(widths[index])).join("  "));
  console.log(rows.map((row) => row.map((cell, index) => String(cell).padEnd(widths[index])).join("  ")).join("\n"));
}

main().catch((error) => {
  console.error(`tailscale-discover: ${error.message}`);
  process.exitCode = 1;
});
