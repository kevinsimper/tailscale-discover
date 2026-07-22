import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function parseStatus(status) {
  const magicDnsSuffix =
    status?.CurrentTailnet?.MagicDNSSuffix ??
    status?.MagicDNSSuffix ??
    inferDnsSuffix(status?.Self);
  const peers = Object.values(status?.Peer ?? {}).map((peer) => ({
    id: peer.ID ?? peer.PublicKey ?? peer.HostName,
    hostname: peer.HostName || trimDot(peer.DNSName) || "unknown",
    dnsName: trimDot(peer.DNSName) || peer.HostName,
    ips: peer.TailscaleIPs ?? [],
    online: peer.Online !== false,
    self: false,
    magicDnsSuffix,
  }));

  const self = status?.Self
    ? {
        id: status.Self.ID ?? status.Self.PublicKey ?? status.Self.HostName,
        hostname: status.Self.HostName || trimDot(status.Self.DNSName) || "local",
        dnsName: trimDot(status.Self.DNSName) || status.Self.HostName,
        ips: status.Self.TailscaleIPs ?? [],
        online: true,
        self: true,
        magicDnsSuffix,
      }
    : undefined;

  return { peers, self };
}

export function parseServeConfig(config, node) {
  const endpoints = [];
  collectConfig(config, node, endpoints, undefined);

  for (const [service, serviceConfig] of Object.entries(config?.Services ?? {})) {
    collectConfig(serviceConfig, node, endpoints, service);
  }

  for (const foreground of Object.values(config?.Foreground ?? {})) {
    collectConfig(foreground, node, endpoints, undefined);
  }

  const seen = new Set();
  return endpoints.filter((endpoint) => {
    const key = `${endpoint.service ?? ""}|${endpoint.type}|${endpoint.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collectConfig(config, node, endpoints, service) {
  const tcp = config?.TCP ?? {};
  const webPorts = new Set();

  for (const [hostPort, webConfig] of Object.entries(config?.Web ?? {})) {
    const { host, port } = splitHostPort(hostPort);
    const handler = tcp[String(port)] ?? {};
    const scheme = handler.HTTP ? "http" : "https";
    webPorts.add(String(port));

    for (const path of Object.keys(webConfig?.Handlers ?? { "/": {} })) {
      endpoints.push({
        node: node.hostname,
        service,
        type: scheme.toUpperCase(),
        url: formatWebUrl(scheme, host || node.dnsName, port, path),
        public: Boolean(config?.AllowFunnel?.[hostPort]),
        source: "config",
      });
    }
  }

  for (const [port, handler] of Object.entries(tcp)) {
    if (webPorts.has(String(port)) || handler?.HTTP || handler?.HTTPS) continue;
    const serviceHost = service?.startsWith("svc:") && node.magicDnsSuffix
      ? `${service.slice(4)}.${node.magicDnsSuffix}`
      : undefined;
    const host = serviceHost || node.dnsName || node.hostname || node.ips?.[0];
    if (!host) continue;
    endpoints.push({
      node: node.hostname,
      service,
      type: handler?.TerminateTLS ? "TLS" : "TCP",
      url: `${handler?.TerminateTLS ? "tls" : "tcp"}://${formatHost(host)}:${port}`,
      public: false,
      source: "config",
    });
  }
}

function splitHostPort(value) {
  if (value.startsWith("[")) {
    const match = value.match(/^\[([^\]]+)]:(\d+)$/);
    return match ? { host: match[1], port: Number(match[2]) } : { host: value };
  }
  const separator = value.lastIndexOf(":");
  if (separator < 0) return { host: value };
  return {
    host: value.slice(0, separator),
    port: Number(value.slice(separator + 1)),
  };
}

function formatWebUrl(scheme, host, port, path) {
  const defaultPort = (scheme === "https" && port === 443) || (scheme === "http" && port === 80);
  const normalizedPath = path?.startsWith("/") ? path : `/${path ?? ""}`;
  return `${scheme}://${formatHost(host)}${defaultPort || !port ? "" : `:${port}`}${normalizedPath}`;
}

function formatHost(host) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function trimDot(value) {
  return value?.replace(/\.$/, "");
}

function inferDnsSuffix(self) {
  const dnsName = trimDot(self?.DNSName);
  const hostname = self?.HostName;
  if (!dnsName || !hostname || !dnsName.startsWith(`${hostname}.`)) return undefined;
  return dnsName.slice(hostname.length + 1);
}

export async function runTailscale(args, { timeoutMs = 8000, env = process.env } = {}) {
  return runCommand("tailscale", args, { timeoutMs, env });
}

export async function runCommand(command, args, { timeoutMs = 8000, env = process.env } = {}) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    return stdout;
  } catch (error) {
    const detail = String(error.stderr || error.message).trim().split("\n").at(-1);
    throw new Error(detail || "Tailscale command failed");
  }
}

export async function probeUrl(url, { timeoutMs = 8000, fetchImpl = globalThis.fetch } = {}) {
  let response = await fetchImpl(url, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 405) {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
  }
  return { status: response.status };
}

export function parseJsonOutput(output) {
  const start = output.indexOf("{");
  if (start < 0) throw new Error("command returned no JSON");
  return JSON.parse(output.slice(start));
}

export async function mapConcurrent(items, concurrency, callback) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await callback(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}
