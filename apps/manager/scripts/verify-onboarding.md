# Onboarding protocol acceptance

`verify-onboarding-runtime.mjs` runs production Manager HTTP/authentication/SQLite,
diagnostic lifecycle, deployment and uplink code with real Node-RED drivers and
wire-protocol test servers. `onboarding-devices.mjs` contains the test devices;
it is not a Manager protocol implementation.

The checks cover temporary-flow cleanup, sparse FC1–4 reads, multiple stations and
periods, exact 125/125/50 reads for 300 points, dropped replies and recovery,
cancellation, S7 scalar conversion and OPC UA Good-value ingestion. Docker instance
identity/listing adapters are fixtures. The sink stops at Manager microbatches:
this does not validate Docker isolation, physical PLCs, encrypted OPC UA, or Cloud
persistence. Browser clicking is a separate acceptance step.

## Prepare the isolated image

Use the repository's supported Node/pnpm environment. Build the candidate Manager
with `apps/manager/Dockerfile`, and prepare a locally verified Node-RED / Node 24
image containing `/usr/src/node-red`. Both images and the installed native modules
must match the target architecture.

From the repository root, prepare and verify the fixed driver closure:

```sh
node --experimental-strip-types scripts/prepare-protocol-seed.mjs
node --experimental-strip-types scripts/verify-protocol-components.mjs --keep
```

Use the exact `stateFile` printed by that successful verification. Set
`EDGE_VERIFY_MANAGER_IMAGE` and `EDGE_VERIFY_NODE_RED_IMAGE` to the locally verified
image references. The following builds a fresh context containing only the two
scripts and verified dependency directory; it never copies business settings.

```sh
export EDGE_VERIFY_STATE=/absolute/path/from/verification/state.json
export EDGE_VERIFY_CONTEXT=$(mktemp -d)
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync, cpSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
const state = JSON.parse(readFileSync(process.env.EDGE_VERIFY_STATE, 'utf8'));
assert.equal(state.verified, true);
const output = process.env.EDGE_VERIFY_CONTEXT;
cpSync(join(state.directory, 'data/node_modules'), join(output, 'node_modules'), { recursive: true, verbatimSymlinks: true });
for (const name of ['onboarding-devices.mjs', 'verify-onboarding-runtime.mjs']) {
  copyFileSync(join('apps/manager/scripts', name), join(output, name));
}
JS
docker build -f apps/manager/scripts/verify-onboarding.Dockerfile \
  --build-arg MANAGER_IMAGE="$EDGE_VERIFY_MANAGER_IMAGE" \
  --build-arg NODE_RED_IMAGE="$EDGE_VERIFY_NODE_RED_IMAGE" \
  -t thinglinks-edge-onboarding-verify:local "$EDGE_VERIFY_CONTEXT"
```

The component verifier's prerequisites and fixed versions are documented in
[protocol-seed](../../../scripts/protocol-seed/README.md).

## Run the checks

The default run exposes no ports and needs no external network. It creates only
synthetic accounts/data in its own temporary filesystem. Never mount a business
data directory or Docker socket into this image.

```sh
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user 1000:1000 \
  --pids-limit 256 --memory 1536m --cpus 2 \
  --tmpfs /tmp:rw,nosuid,nodev,size=536870912,uid=1000,gid=1000 \
  thinglinks-edge-onboarding-verify:local
```

Success prints `passed: true` and exits zero. A failure exits nonzero with bounded
synthetic protocol evidence. `KEEP_PREVIEW=1` retains the successful process for
browser testing; for that mode replace `--network none` with
`-p 127.0.0.1:19130:19130` and use a uniquely named detached container. Port 19130
must be free. The fixture-only login is `admin` / `onboarding-acceptance-only`.

While the preview runs, the JSON report is at
`/tmp/onboarding-acceptance/result.json` inside the container. Export it before
stopping; tmpfs data is temporary. The optional
`/tmp/onboarding-acceptance/block-cleanup` marker deliberately fails the cleanup
adapter for browser recovery tests. Removing that marker and retrying cleanup
must return the instance to a usable state. It is not a product API.

Record the exact image IDs, test output and browser results under ignored `tasks/`.
Clean only containers created for this run. Component-verifier resources have
their own ownership-checked `--cleanup` command using the original state file;
do not substitute prefix-based pruning.
