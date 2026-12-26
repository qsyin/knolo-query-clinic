# Reproduce a result or test a release

Run commands from the project root after `npm ci --ignore-scripts --no-audit --no-fund`. The [lockfile](package-lock.json) fixes Knolo Box 0.1.2, MCP 0.2.4, CLI 6.2.11, Core 6.2.4 and Tools 0.2.2. The upstream guides cover [pack creation and mounting](https://github.com/HiveForensics-AI/knolo-core/blob/main/docs/guides/pack-share-mount.md), [portable bundles](https://github.com/HiveForensics-AI/knolo-core/blob/main/docs/guides/receipt-bundle.md) and [verified answers](https://github.com/HiveForensics-AI/knolo-core/blob/main/docs/guides/verified-answer.md). Their main branch may describe newer releases.

## Verify the saved example

```sh
node node_modules/@knolo/cli/bin/knolo.mjs receipt verify receipt.json --pack after.v5
node node_modules/@knolo/cli/bin/knolo.mjs receipt cite receipt.json --pack after.v5
npm run verify
```

Compare the first two outputs with [verify.json](verify.json) and [cite.json](cite.json). The last command rebuilds the packs and policy, checks the 104 stored bundles, repeats both CLI checks and compares the offline casebook with its source.

The original shelf query is at zero-based indices 0 and 1 in [evidence.json](evidence.json). The shortest fix occupies 18 and 19. Entry 19 is [receipt.json](receipt.json). The casebook's **Inspect both receipts** panel gives extraction commands for any pair.

To regenerate the casebook run `npm run view:build`. To capture a complete new set in a **new** directory run `npm run build:pack -- fresh-proof`. The run creates an isolated home, uses only the files scope, checks the exported content against the card list, mounts both images by digest and queries through MCP over stdio. It reads each returned range back with `knolo_get`. New receipt IDs, times and bundle digests will vary. `npm run replay` compares stable fields including terms, plan and result roots, ordered object IDs and expected-text positions.

## Use your own local packs

1. Copy [pins.json](pins.json). Set each `image` and `policy` relative to that file and use the corresponding byte SHA-256 and state root. Use trusted V5 chunk images with local policies permitting query and read for the mounted principal. The probe stops on errors or filtered results.
2. Copy [cases.json](cases.json). Provide 1–40 unique IDs, plain queries and case-sensitive literal expectations. Start with one short question whose intended answer you already know.
3. Run one comparison, then the full suite. The following commands use the supplied files so they also work unmodified.

```sh
node clinic.mjs --pins pins.json --cases cases.json --explain screen
node clinic.mjs --pins pins.json --cases cases.json --json
npm run export -- cover accepted --pins pins.json --cases cases.json
```

`export` writes each shortest passing query's two official bundles and a `results.json` with verification and citation outputs. The two ties in `cover` give four bundles. An existing output directory is never replaced. A `HOLD` creates no directory and exits 2. **Keep custom outputs private.** Bundles contain query text and policy. JSON reports also include expectations and local pin paths.

### Turn a decision into a regression test

`node clinic.mjs --check` exits 2 if any original query needs attention. This is expected on the demo. For a reviewed baseline run `npm run check`, equivalent to the following command.

```sh
node clinic.mjs --check --plan reviewed.json --cases cases.json --pins pins.json
```

[reviewed.json](reviewed.json) maps each ID to one accepted shortest search or `null` for an explicit hold. Exit 0 means each choice is still minimal and passes both pins, and every hold still needs review. Exit 2 means a decision changed, or an ID appeared or disappeared. Operational errors exit 1.

## Limits

[The evaluator](clinic.mjs) normalizes queries with NFKC and collapses whitespace. It accepts 1–8 plain words up to 512 UTF-8 bytes, excluding operators, punctuation and existing quotes. For `n` words it tests `1 + n(n+1)/2` candidates per pin. It minimizes the number of quoted words and preserves all ties. It never adds or reorders words.

Coverage uses distinct lowercased words in the actual plan. Repetition carries no extra weight. This tests a single contiguous quote, two pins, a result limit of eight and returned excerpts up to 4 KiB. A literal beyond that range can cause a hold. Neither this check nor a receipt establishes semantic truth or performance on a future pack.
