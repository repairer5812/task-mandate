# @task-mandate/cli

Command-line tool (`tm`) for `task-mandate`: Ed25519 key generation, single-mandate issuance and inspection, long-running chunked task delegation (`delegate`, `run`, `list`, `stop`), and mock identity provider attestations (`idp keygen`, `idp attest`).

Experimental research implementation (0.4). Not for production.

[Test with an AI agent](https://github.com/repairer5812/task-mandate/tree/main/examples/agent-sandbox) using the public mock API.

## Install

```bash
npm i -g --ignore-scripts @task-mandate/cli
```

## Example

```bash
mkdir -m 700 keys
tm keygen --out keys/me.json
tm keygen --out keys/agent.json

tm issue \
  --principal-key keys/me.json \
  --agent-pub keys/agent.pub.json \
  --site https://court.example \
  --task reserve \
  --resource court-3 \
  --max-actions 1 \
  --duration 30m \
  --profile v1 \
  --out mandate.txt

tm inspect mandate.txt
```

`tm keygen` writes the private key and a sibling `.pub.json`, both with mode 0600. It stops with an error if either file exists. `tm idp keygen` stops if its output file exists. `--force` replaces the files. The repository `.gitignore` excludes `keys/`. A key file that is not valid JSON is reported by file name only.

`--profile` is `v0` (the default) or `v1`. With `v1` and `--max-actions`, `tm issue` adds a random task ID and sets the task end to the mandate expiry. `--task` and `--resource` must not contain control characters. `--max-actions` must be an integer greater than or equal to 1. `--site` must be an http or https origin with no path. `tm inspect` prints `status` `verified` or `UNVERIFIED`. `UNVERIFIED` means the file decoded but the mandate failed the shape or signature check.

## Long tasks

```bash
tm delegate --principal-key keys/me.json --agent-pub keys/agent.pub.json \
  --site https://court.example --task watch-and-reserve --resource court-3 \
  --max-actions 1 --for 7d --profile v1 --out mandate.txt
tm run <task-id>
tm list
tm stop <task-id>
```

`tm delegate` prints the task ID and keeps task state under `TM_HOME` (default `~/.task-mandate`). `tm run` writes a new chunk to the output file when half of the current chunk is left. Chunks are 10 minutes by default (`--chunk`). With `--person-attestation`, `tm run` rereads that file for each chunk and refuses an attestation for another site, another person, or another principal key. `tm stop` prints the last chunk expiry recorded in the task state. A command that waits more than 5 seconds for the task lock prints the holder's pid on stderr.

## Key storage

`tm delegate` copies the principal private key to `principal.jwk` in the task folder, because `tm run` signs each chunk with it. The file has mode 0600. A task folder and a `TM_HOME` that `tm` creates have mode 0700. An existing `TM_HOME` keeps its mode. `tm stop` deletes the copy, and `tm run` deletes it when the task is stopped or finished. If the task ends while `tm run` is not running, run `tm stop <task-id>` to delete it. The key file you pass to `--principal-key` is not changed.

File modes do not separate programs that run under the same OS account. While the copy exists, an agent running under your account can read it and sign mandates with your principal key for any site and task. Give the agent only the agent key and the mandate file, for example through a container or another OS account. `tm` writes the mandate file with mode 0600.

## License

Apache-2.0
