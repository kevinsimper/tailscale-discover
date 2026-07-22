# tailscale-discover

Discover the Tailscale Serve endpoints configured on other nodes in your tailnet.
It lists only client-facing addresses and intentionally excludes local proxy targets.

## Requirements

- Node.js 20 or newer
- The `tailscale` CLI, connected to your tailnet
- Tailscale SSH enabled and permitted to each node you want to inspect
- Permission to run `tailscale serve status --json` on those nodes

Alternatively, use traditional OpenSSH over the tailnet with an existing trusted
host key and login configuration.

## Run

```sh
cd ~/projects/tailscale-discover
npm test
node src/cli.js
```

Inspect one node, include the local node, or produce JSON:

```sh
node src/cli.js server-name
node src/cli.js --include-self
node src/cli.js --json
node src/cli.js --user root --verbose
node src/cli.js --transport openssh --user kevin --verbose
node src/cli.js --no-probe
```

Install a command linked to this checkout:

```sh
npm link
tailscale-discover --help
```

Example output:

```text
NODE        SERVICE   TYPE   SOURCE  ACCESS   URL
homeserver  -         HTTPS  probe   tailnet  https://homeserver.example.ts.net/
devbox      svc:docs  HTTPS  config  tailnet  https://docs.example.ts.net/
```

## How it works

The tool reads peers from `tailscale status --json`. For each online peer, it runs
the following through Tailscale SSH, with four queries in flight by default:

```sh
tailscale serve status --json
```

It understands node-level, foreground, and Tailscale Services configurations. If
SSH inspection fails, it probes the node's standard MagicDNS HTTPS URL and reports
it with `source: "probe"` when reachable. This fallback finds the common root URL,
but SSH remains necessary to enumerate paths and nonstandard ports. Disable probing
with `--no-probe`.

When probing finds an endpoint but SSH inspection was unavailable, JSON output puts
that limitation under `warnings`; `errors` is reserved for nodes where discovery
found nothing.

A failed or unauthorized node does not stop discovery; use `--verbose` to see those
errors or `--json` to receive them in a structured form.

## Security and limitations

This is SSH-based discovery, not a central registry. With the default transport, it
cannot inspect a node unless integrated Tailscale SSH is enabled and policy grants
command access. Integrated Tailscale SSH hosting is limited to Linux and the open
source macOS `tailscale` + `tailscaled` variant. For other systems, `--transport
openssh` uses your existing OpenSSH keys and configuration over the tailnet.

The OpenSSH fallback sets `BatchMode=yes` and never automatically disables or
bypasses host-key checking. Connect with `ssh user@node` once yourself if you need
to review and trust a new host key. Granting shell access solely for discovery may
be broader access than you want; do not weaken your policy for this tool. A future
node agent could expose only sanitized metadata under a narrower ACL.

Configuration-derived entries report configuration, not reachability. Tailnet
access rules may still prevent connection to one of those entries. Probe-derived
entries were reachable when discovery ran, but only reveal the standard HTTPS root.
