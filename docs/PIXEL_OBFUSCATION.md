> Historical deployment notes. Current operations: [standalone architecture and recovery](STANDALONE.md) and [DEPLOYMENT.txt](../DEPLOYMENT.txt). Older cron, image, database, and cross-project references below are not current instructions.

# Pixel obfuscation — current generation and historical design

**VERSION: v5** · 2026-09-17
CHANGELOG:
- v5: distinguish current obf14 reliability structure from historical obf4 control-flow design
- v4: obf5 — XOR-encrypted string table (per-index key) + fragmented URLs; no plain-base64 decoding left
- v3: obf4 rewrite — generated template (string-array + base64, state machine, VM payload sender, opaque predicates, dead code); size/latency measurements
- v2: removed debugger trap (obf3)
- v1: initial (obf1 → obf2)

## Current release 1.0.7

The identity marker is `ds-px-v8-obf14`. Provider URLs and key names still use
the XOR string table and fragmented URL decoding. Independent provider functions
now replace the old flattened switch dispatch so setup failures are isolated and
body deadlines are explicit. The document-local installation/page guard and
`pxv` marker are intentionally readable. Global console overrides are removed.

Identity and IP/form templates are separate: identity does not include form
capture. The IP/form and form-leg generated files were unchanged in this release.
The supported identity placeholders are `__INSTALL__` and `__CUSTOM_U__`.
See [PIXEL_HARDENING.md](PIXEL_HARDENING.md) for execution rules and validation.
The sections below describe historical obf4/obf5 techniques and measurements;
they are not assertions that the current template still has a switch machine,
embedded form module or identical payload fields.

## Goal & threat model

The served pixel JS (`GET /sync/resolve` response) and its browser "preview"
should leak as little as possible about provider endpoints, identity
mechanics, and our infrastructure. The threat is **static analysis**: anyone
viewing the source, grepping page sources, or running scanners. (Network
calls themselves remain visible in DevTools — structural, because provider
cookies require the browser to contact provider domains; see
SERVER_SIDE_FEASIBILITY.md.)

Obfuscation raises the cost of analysis; it cannot make valid JS
unreadable forever.

## Historical architecture (obf4)

The served JS is assembled from two generated files:

```
src/pixel/obf-template.js   ← main pixel (ds-px-v8-obf4)
src/pixel/leg-form.js       ← form capture (datasdk-form-v3-obf)
```

Both are **generated** by `scripts/build_obfuscated.py` from string tables
and injected by `pixelJs()` in `src/server.mjs` via two placeholders:
`__INSTALL__` (the install-id JSON) and `__FORM_LEG__` (the form module).
The wire payload format is identical to the pre-obfuscation pixel.

## Technique 1 — String-array indirection + XOR-keyed decode

Every meaningful string (provider URL fragments, `/id`, payload keys, tag
values, property names like `fetch`/`appendChild`/`resolve`, config values)
is **XOR-encrypted with a per-index key**, then base64-encoded, and stored
in a **shuffled array**:

```js
var A=["f4pL6g==", "QmhpdA==", "CVJQVQ==", ...];
function d(i){
  var b=atob(A[i]),o='',k=(i*29+167)&255;
  for(var j=0;j<b.length;j++)o+=String.fromCharCode(b.charCodeAt(j)^k);
  return o;
}
```

- The key derives from the slot index (`(i*29+SALT)&0xFF`), so **every
  entry uses a different key** — a plain `atob` dump returns garbage
- The array is shuffled deterministically by the generator, so indexes
  mean nothing and regeneration rotates both order and keys
- **Provider URLs are fragmented**: each URL is split into 2-4 pieces
  stored in separate slots, reassembled at runtime as
  `d(a)+d(b)+d(c)` — the full URL never exists in one place, on disk or
  after decryption of any single entry

## Technique 2 — Identifier mangling + property indirection

- All locals are 1-2 characters (`_`, `$`, `q`, `d`, `P`, `s`, `k`, `c`…)
- Global/property references are reconstructed via the decoder:
  `document[d('createElement')]`, `window[d('fetch')]`,
  `liQ[d('resolve')]`, `r[d('md5')]`
- Computed keys replace object literals:
  `{[d('tag')]: k[0]}` instead of `{tag: t}` — the wire JSON is unchanged

## Technique 3 — Control-flow flattening (state machine)

The top-level init sequence (console block → liQ config → lc2.js load →
fxf → td → form hooks) is rewritten as a dispatcher loop:

```js
var s=0;
for(;;){
  switch(s){
    case 0: /* ... */ s=1; break;
    case 1: /* ... */ s=2; break;
    ...
    case 5: return;
    case 99: /* dead */ break;
  }
}
```

Reading the execution order now requires following the state transitions —
each block's `s=N;break;` is the only clue to what runs next.

## Technique 4 — Opaque predicates

Transitions are gated by always-true arithmetic that is hard to infer
statically:

```js
if((3^2)!==1){s=99;break;}   // 3^2 === 1 → always false branch
if((5&3)!==1){s=99;break;}   // always passes
if((9%4)!==1){s=99;break;}   // always passes
```

These are engine-stable (pure integer arithmetic, no type coercion) and
guard every state. The `s=99` dead branch exists in the switch but is
unreachable.

## Technique 5 — Dead-code injection

A believable-but-unused routine (`F(x)` — a fake rolling hash) sits in the
code, is "used" by the unreachable `case 99` and by `case 5` with a no-op
argument, and contributes nothing to behavior. It makes the file look like
it does more than it does.

## Technique 6 — Selective virtualization (the payload sender)

The most sensitive function — building the `/id` envelope and firing the
fetch — is implemented as a **bytecode interpreter**:

```js
function P(t,x){
  var k=[0,0,0], p=0, c=[2,3,4,5,0], g=0;
  for(;;){
    var o=c[g++];
    if(o===0)break;
    else if(o===2){ k[0]=t; k[1]=x; }
    else if(o===3){ /* build envelope object; JSON.stringify it */ }
    else if(o===4){ /* build fetch options */ }
    else if(o===5){ /* window.fetch(url, opts).catch() */ }
  }
}
```

The bytecode `[2,3,4,5,0]` = push args → build envelope → build options →
send → end. To understand what `P` does, an analyst must first reverse the
five-op instruction set. Only this function is virtualized — full-program
VM would add real overhead for no extra value here.

## The form leg (datasdk-form-v3-obf)

Same treatment, self-contained: its own base64 table + decoder, mangled
helpers (`H` sha256, `C` context detection, `X` capture, `L` field
detection), and its own flattened state machine registering
submit → blur → change → fetch-hook listeners. It calls the main scope's
`P` (shared closure) and emits the same `tag:"input"` wire payload.

## Wire-format invariant (NEVER break)

Whatever the source looks like, the POST to `/id` must stay:

```json
{"tag":"li|fxf|td|input","data":{...},"i":"<install_id>","url":"...","ts":123}
```

with `data` keys exactly `md5`, `sha256`, `tuid`, `email`, `context`,
`submitted`, `field`. Obfuscate how they're BUILT, never their final names.
`window.liQ` stays literal (LiveIntent's public API). Browser globals
(`window`, `document`, `fetch`, `atob`, `crypto.subtle`, `TextEncoder`,
`URL`, `JSON`) cannot be hidden and are generic anyway.

## Measurements (obf4 vs before)

| Version | Uncompressed size |
|---|---|
| v8 plain | ~4.2 KB |
| obf1 | 4,609 B |
| obf2 | 5,584 B |
| obf4 | 6,334 B |

- Gzipped at the edge: ~2 KB — bandwidth cost negligible
- Leg latency (page `ts` → `received_at`): deltas +25…+123 ms across
  legs, within normal noise (leg network calls vary 300–2000 ms) —
  **no measurable slowdown**. The decode work happens once per page load:
  ~60 `atob()` calls + one 5-op VM loop ≈ microseconds, off the
  per-request path entirely.

## How to regenerate / rotate

```bash
python3 scripts/build_obfuscated.py   # rewrites obf-template.js + leg-form.js
```

- Edit the string tables at the top of the generator to change/rotate the
  layout; the shuffle reorders indexes automatically
- After regenerating: `npm test` → rebuild → verify markers + leg posts
  (see checklist below)
- Never hand-edit the generated files; edit the generator

## Test checklist after every obfuscation change

1. `npm test` — asserts markers (`ds-px-v8-obfN`, `datasdk-form-vN-obf`)
   and **absence** of provider domains / readable tag literals
2. Rebuild + `curl` the served JS: markers present, `grep -cE
   'liadm|usbrowserspeed|alocdn'` = 0
3. **Critical**: wait ~5 min and confirm all legs still post —
   `payloads` counts for li/fxf/td/input keep growing
4. Spot-check one decoded payload in CH to confirm wire format intact

## Marker history

- `ds-px-v8-obf1` — hex strings, readable keys
- `ds-px-v8-obf2` — computed keys + config hex, debugger trap, console block
- `ds-px-v8-obf3` — obf2 minus debugger trap
- `ds-px-v8-obf4` — generator-based, string array (plain base64) + VM + flattening
- `ds-px-v8-obf5` — current: XOR-keyed table (per-index key) + fragmented URLs
- `datasdk-form-v1-obf` … `v4` — form leg progression (v4 = XOR-keyed)

## Further levels (if ever needed)

1. XOR/RC4-style runtime encoding (atob → custom stream cipher)
2. Program-wide VM (virtualize the legs too, not just `P`)
3. String-splitting across far-apart fragments
4. Domain-lock: self-disable unless `location.hostname` is allowlisted
5. WebAssembly for decoder/leg logic
6. `javascript-obfuscator` for full control-flow flattening (adds a build
   dependency; the generator above covers the high-value subset)

## Revert points

- Pre-obfuscation baseline: `07fafe6`
- obf1: `152b52a` · obf2: `efd8cc1` · obf3: `e4cb37d` · obf4: follow-up commit
