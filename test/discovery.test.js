import assert from "node:assert/strict";
import test from "node:test";
import { parseJsonOutput, parseServeConfig, parseStatus, probeUrl } from "../src/discovery.js";

const node = {
  hostname: "server",
  dnsName: "server.example.ts.net",
  ips: ["100.64.0.2"],
};

test("parses peers from tailscale status and trims DNS dots", () => {
  const result = parseStatus({
    Self: { HostName: "laptop", DNSName: "laptop.example.ts.net." },
    Peer: {
      key1: {
        ID: "1",
        HostName: "server",
        DNSName: "server.example.ts.net.",
        TailscaleIPs: ["100.64.0.2"],
        Online: true,
      },
    },
  });
  assert.equal(result.peers[0].dnsName, "server.example.ts.net");
  assert.equal(result.peers[0].magicDnsSuffix, "example.ts.net");
  assert.equal(result.self.self, true);
});

test("extracts HTTPS paths without leaking proxy targets", () => {
  const endpoints = parseServeConfig(
    {
      TCP: { "443": { HTTPS: true } },
      Web: {
        "server.example.ts.net:443": {
          Handlers: {
            "/": { Proxy: "http://127.0.0.1:3000" },
            "/docs": { Proxy: "http://127.0.0.1:4000" },
          },
        },
      },
    },
    node,
  );
  assert.deepEqual(endpoints.map((item) => item.url), [
    "https://server.example.ts.net/",
    "https://server.example.ts.net/docs",
  ]);
  assert.equal(JSON.stringify(endpoints).includes("127.0.0.1"), false);
});

test("extracts HTTP, TCP, Services, foreground config, and funnel state", () => {
  const endpoints = parseServeConfig(
    {
      TCP: {
        "80": { HTTP: true },
        "5432": { TCPForward: "127.0.0.1:5432" },
      },
      Web: {
        "server.example.ts.net:80": { Handlers: { "/app": { Proxy: "http://127.0.0.1" } } },
      },
      AllowFunnel: { "server.example.ts.net:80": true },
      Services: {
        "svc:wiki": {
          TCP: { "8443": { HTTPS: true } },
          Web: {
            "wiki.example.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9000" } } },
          },
        },
      },
      Foreground: {
        session: { TCP: { "22": { TCPForward: "127.0.0.1:22" } } },
      },
    },
    node,
  );

  assert.deepEqual(
    endpoints.map(({ service, type, url, public: isPublic }) => ({ service, type, url, public: isPublic })),
    [
      { service: undefined, type: "HTTP", url: "http://server.example.ts.net/app", public: true },
      { service: undefined, type: "TCP", url: "tcp://server.example.ts.net:5432", public: false },
      { service: "svc:wiki", type: "HTTPS", url: "https://wiki.example.ts.net:8443/", public: false },
      { service: undefined, type: "TCP", url: "tcp://server.example.ts.net:22", public: false },
    ],
  );
});

test("parses JSON after an SSH banner", () => {
  assert.deepEqual(parseJsonOutput("Welcome to server\n{\"TCP\":{}}\n"), { TCP: {} });
});

test("uses a Service DNS name for TCP-only Services", () => {
  const endpoints = parseServeConfig(
    {
      Services: {
        "svc:database": {
          TCP: { "5432": { TCPForward: "127.0.0.1:5432" } },
        },
      },
    },
    { ...node, magicDnsSuffix: "example.ts.net" },
  );
  assert.equal(endpoints[0].url, "tcp://database.example.ts.net:5432");
});

test("probes a URL without following redirects", async () => {
  let receivedOptions;
  const result = await probeUrl("https://server.example.ts.net/", {
    fetchImpl: async (_url, options) => {
      receivedOptions = options;
      return { status: 302 };
    },
  });
  assert.equal(result.status, 302);
  assert.equal(receivedOptions.method, "HEAD");
  assert.equal(receivedOptions.redirect, "manual");
});

test("retries a rejected HEAD probe with a minimal GET", async () => {
  const methods = [];
  const result = await probeUrl("https://server.example.ts.net/", {
    fetchImpl: async (_url, options) => {
      methods.push(options.method);
      return options.method === "HEAD"
        ? { status: 405 }
        : { status: 200, body: { cancel: async () => {} } };
    },
  });
  assert.deepEqual(methods, ["HEAD", "GET"]);
  assert.equal(result.status, 200);
});
