# Native edit compiler (not enabled)

`src/freehand/native-edit-compiler.ts` translates one v2 JSON editing file into Pi Durable 1.7.0 `ContextEdit[]`. No shipping profile imports it. It does not create files, mutate storage or substitute messages on a request. To reproduce the passive native-history checks, run `npx vitest run tests/native-edit-compiler.test.ts` after `npm ci`; `npm run check` also runs the full suite, typecheck and build.

## Caller contract

- Read a native `ContextView` at a visible entry of a specific conversation. Supply that conversation, cutoff entry, revision and a unique host-issued export ID to `exportNativeContext`. Use the actual native view, not separately deserialized arrays: in 1.7.0 native `messages` retain the object identities of the contributions that supplied them. At a fork taken mid-round, Pi may synthesize a missing result. That message remains in native model context, but has no source slot and is omitted from the editing file. The compiler recognizes the pinned native placeholder at its owning call position and privately accounts for it when validating that round. The file cannot supply, modify or store it; every actual result still requires its own reference.
- Write `file` to the editing interface. Each retained item carries the host-generated `ref` of one **effective** entry slot, including the source owner; a new user item carries `ref: null`. Compile the parsed JSON against the host's retained or independently reconstructed export. Header and slot hashes are provenance labels, **not** authorization tokens or proofs of freshness. Refs must be in that export's private lookup and can be used at most once. The returned file and edit operations do not alias the trusted snapshot.
- A successful compile returns replacements/omissions to append together in **one** native edit entry (no entry for an empty result). It does not commit. On rejection nothing is written. The caller still needs a transaction checking the actual branch, revision, head and permitted suffix, plus idempotent receipts, export/ack recovery and fresh references on re-export. Never apply the same operations later to a different base.

## Placement and validation

Pi re-derives each target from a whole replacement, so compile from *effective* messages, never original payloads. Untouched siblings are carried in target arrays. Requested items are assigned to nondecreasing target entries; when a later source must precede an earlier source, items may share an anchor. An inserted summary uses a removed slot in the gap if possible. The raw entries stay immutable. Retained items must keep role/header and opaque content (including signatures, tool arguments and existing images); ordinary text is editable. New contributions here are user text or branch-model-normalized inline user images, not invented assistant/tool messages. References distinguish equally worded slots; validating content does not assign identity.

Complete tool rounds can move. Within a parallel round, requested results **must be in call order**, as in the native model view. The compiler rejects a result-only swap instead of accepting an edit the model cannot see. Valid results that physically arrived out of order can stay in their own source entries; Pi renders them in call order.

## Importing an image in a native session

A v2 file can add `{ref:null,message:{role:"user",timestamp:0,content:[{type:"image",mimeType:"image/png",data:"<canonical base64 bytes>"}]}}` to `items`. A retained user item may also gain an inline image; its original opaque parts must stay intact. New assistant/tool images and URLs/paths in place of bytes are not allowed. The async compiler validates the envelope and item provenance, then fits newly supplied user images to the conversation's selected model with Pi's Photon processor. The final native edit holds the fitted bytes, MIME type and conversion notes; the model request does not substitute a different image. The synchronous compiler still refuses new image data.

The per-file 16 MiB and per-image 8 MiB encoded input bounds still apply. Text-only models reject new images. A missing model in the trusted catalog is an internal failure, not a safely retained user edit. The host's tool boundary archives invalid bytes and keeps history unchanged; an invalid pending edit at idle admission refuses that admission.

## Boundaries

The compiler targets active `pi.user`, `pi.assistant` and `pi.tool-result` contributions. It can account for a leading host-owned system baseline, but does not grant references to it or cross it for a move. It refuses unsupported positional system/head contributions, unknown model-bearing entry kinds, unrecognized synthesized messages or dropped source slots, invalid pairs and insertions with no editable anchor. Historical head changes and full transcript parity remain separate checks. No benchmark, cost or transport claims follow from this component.
