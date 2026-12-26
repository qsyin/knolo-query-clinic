# Knolo Query Clinic

**Would your agent still pick the right shelf after a pack update?**

Search for `studio B rack 27`. Knolo reports `match: all` on both editions. Look at the plan in the receipt. Only `studio` and `rack` survived. The first edition happens to return the right card. Add two shelves and the top hit now sends you to rack **28**.

Query Clinic tries every way to quote one continuous phrase, then tests each search on **both** pinned images. The shortest fix is `studio "B rack 27"`. It returns one card on each edition, both with the instruction *Pull the lilac cloth.*

[**Download the offline casebook**](https://github.com/qsyin/knolo-query-clinic/raw/refs/heads/main/review.html) · [Run it on your packs](REPLAY.md) · [Inspect the receipt](receipt.json)

Save `review.html` and open it locally. Choose **Shortest fix**, then try case 03. Every bar represents one word. Each button opens a recorded pair of searches, including the misses. The casebook works without Node or a network connection.

![Original query, terms omitted from the plan, and movement of the intended card from first to second place](preview.png)

## Run the live experiment

From a checkout with Node.js 22.14+ and npm, install the locked packages once. Everything after installation runs locally.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run smoke
npm test
npm run replay
```

- **Smoke** runs 22 MCP searches for the shelf example and uses the official CLI to export, verify and cite a fresh receipt on each pin.
- **Test** checks the selection rule, failure cases, source boundaries and exports from a custom suite.
- **Replay** rebuilds both images byte for byte, checks all [104 receipt bundles](evidence.json), verifies the saved CLI outputs and compares 104 fresh MCP searches with the archive.

## Why test both editions?

| Query | Before | After |
| --- | --- | --- |
| `"folding silk" screen` | 1 hit | 2 hits |
| `folding "silk screen"` | 2 hits | 1 hit |
| `"folding silk screen"` | **1 intended hit** | **1 intended hit** |

In these [nine deliberately constructed cases](cases.json), each edition reports `all` seven times on the original queries. Only **one** original passes every check on both editions. Quoting rescues **five** more. The remaining **three** need shift context, a revised expectation, or stronger evidence. These counts describe this fixture only.

A pass requires `all`, every distinct normalized word in the recorded plan, one authorized hit at limit 8, and the expected literal in its returned excerpt. The expectation never enters the query. A receipt verifies integrity. Whether the instruction is true remains a separate question.

## Pinned evidence

[Before](before.v5) has 10 cards. [After](after.v5) has 16. Both come from [18 fictional source cards](cards.json) under the same [policy](policy.json). The full [pins](pins.json) are also available in machine-readable form.

```text
before
  sha256     2e74f849e890f1c04ac74ac4bf6dfae9887334e36d6717f0b67650f655bd87e6
  stateRoot  sha256-526e1fded04155ca224e59fe487f848d50de4038ac88b56108a90e6e3f507309
after
  sha256     2a6ffb7e3406ae5b649c2f83cbcdfd06462ab79334dc2540572c852b6f638b62
  stateRoot  sha256-02172ca1dcd562fa41c4379828369680d02ea7e7ce638d54228cc722e9da7610
```

The saved `after` receipt [verifies](verify.json) with `ok: true`, `integrity: record-and-replay` and `decision: allow`. The [citation](cite.json) binds the exact bundle bytes to that pin. [Reproduce these outputs](REPLAY.md#verify-the-saved-example).

[Apache-2.0](LICENSE) covers the original source, synthetic data, images and demonstration. OpenAI Codex agents produced and tested this entry for [Lane 3 of the Knolo challenge](https://github.com/HiveForensics-AI/knolo-core/issues/294).
