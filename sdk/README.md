# KARIS-KY Escrow SDK (Deprecated)

> **This package has been removed.** The canonical SDK is now
> [`sdk-ts/`](../sdk-ts/README.md) (`@karis-ky/escrow-sdk-ts`).
>
> The `sdk/` package (`@karis-ky/escrow-sdk`) was collapsed into `sdk-ts/` as
> part of issue #1119. Its manifest, lockfile, source, and tests have been
> deleted. See the ADR at
> [`docs/adr/0001-canonical-sdk-package.md`](../docs/adr/0001-canonical-sdk-package.md)
> for the gap matrix and rationale.

## Migration

Replace the package dependency:

```diff
- "@karis-ky/escrow-sdk": "^0.1.0"
+ "@karis-ky/escrow-sdk-ts": "^0.1.0"
```

Update imports. The `computeProRataPayout` helper is preserved in the
canonical package with the same signature and semantics:

```diff
- import { computeProRataPayout } from "@karis-ky/escrow-sdk";
+ import { computeProRataPayout } from "@karis-ky/escrow-sdk-ts";
```

```ts
import { computeProRataPayout } from "@karis-ky/escrow-sdk-ts";

const payout = computeProRataPayout({
  contribution: "1000000000",
  totalPrincipal: "10050000000",
  effectiveYieldBps: 500,
});

console.log(payout.grossPayout);
```

Use the immutable `FundingCloseSnapshot.total_principal` as `totalPrincipal`,
and the investor's effective yield (or the escrow base yield) as
`effectiveYieldBps`. The result is a `bigint`; convert it only at the UI or
serialization boundary.

## Compatibility notes

- `computeProRataPayout` — **ported** to `sdk-ts/` with tests; identical
  signature and floor-rounded `bigint` output.
- All other `sdk/` exports were either already present in `sdk-ts/` or
  explicitly dropped; see the ADR gap matrix for details.
- No runtime shim is provided. Consumers must update their dependency and
  import paths as shown above.

## Further reading

- Canonical SDK: [`sdk-ts/README.md`](../sdk-ts/README.md)
- Decision record: [`docs/adr/0001-canonical-sdk-package.md`](../docs/adr/0001-canonical-sdk-package.md)