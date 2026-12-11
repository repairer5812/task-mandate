# Security Policy

## Status

task-mandate is experimental research code (0.4). It is not for production use. It has had automated review only. No independent human security audit has been done.

## Supported versions

| Version | Supported |
| --- | --- |
| 0.4.x | Yes (experimental) |
| 0.3.x | Yes (experimental) |
| 0.2.x | Yes (experimental) |
| 0.1.x | Yes (experimental) |
| < 0.1.0 | No |

## Reporting a vulnerability

Use GitHub private vulnerability reporting on this repository (Security tab, Report a vulnerability). Do not open a public issue or pull request for an undisclosed vulnerability.

## Known limitations

- The person attestation helpers (`issuePersonAttestation`, `tm idp`, and the demo's `/sim/attest`) are a mock identity provider. They do not verify anyone's real identity.
- v0 has no online revocation. Stopping a task stops renewal, and the last chunk stays valid until `exp + clockSkewSec`. The pilot profile records revocation in the site store. It does not ask the principal's key holder.
- `tm delegate` keeps a copy of the principal private key under `TM_HOME` until `tm stop` runs or `tm run` ends the task. File permissions do not keep it from other programs of the same OS account, including the agent.
- Pilot owner page: it checks the signed entries against the receipt IDs, the count, and the task status in the response. It does not yet show values read from the signed entries, and it cannot prove that a later entry for the task was left out of the response.
- Pilot key deactivation is global for a key id. An issuer can switch off a key only while no other issuer's task uses it; after that, every issuer's registrations with that key are refused.
- Pilot rate limiting: when the key map is full, new clients share one overflow window, so a flood can delay new clients for that window. Authenticated owner and issuer requests are not rate limited.
- Postgres pilot store: the site-wide nonce cap is approximate under concurrent admits for different tasks, and each audit append reads the whole log.
- Websites see the principal key thumbprint (`iss`) and the agent key thumbprint (`keyid`). Reusing a key across websites lets them link requests, even when attestation subjects differ per website.
