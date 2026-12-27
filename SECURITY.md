# Security Policy

## Reporting a Vulnerability

Report it privately through GitHub: on <https://github.com/yorch/flight-recorder>, open the **Security** tab
and choose **Report a vulnerability** (a private security advisory). Please do not open a public issue for it.
Include the affected commit, how to reproduce it, and what an attacker gains. Never include real keys or
credentials.

## Deployment Model

The control plane is for **localhost only**. The console has no user accounts or login:
`docker-compose.ui.yml` publishes it on `127.0.0.1:7070`, and anyone who can reach it can start runs that use
your model keys and stored test credentials. Never expose it directly. Remote access has to go through an
authenticating front such as `scripts/ui-gate.ts` (see the README). The runner daemon controls Docker on the
host; bind it to loopback, or on Linux to the Docker bridge gateway, never to a public interface.

## Trust Boundaries

| Component | Trust |
|---|---|
| Pages under test | Untrusted. Sandboxed Chrome in a disposable container; all egress goes through an allowlisting proxy. `network: "full"` still blocks private and metadata addresses unless the spec lists the host. |
| Model output | Untrusted. Schema-validated, never passed to a shell, and unable to pass a run by its own claim. |
| Console container | No Docker socket. The runner copies and validates each request before using it. |
| Runner daemon | Trusted. Runs on the host, talks to Docker, requires a bearer token. |
| `./secrets/` | Trusted. Models see placeholders; logs and reports are redacted. **Video and screenshots are not**: a secret shown in an unmasked field is visible in them, so use test credentials. |

The full model, including the accepted residual risks, is in [SPEC §2.6](SPEC.md) and §16.2.
