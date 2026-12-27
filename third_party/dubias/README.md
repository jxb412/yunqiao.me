# Offline numerical fingerprint detector

Source is [Ikaleio/dubias at 8256f190](https://github.com/Ikaleio/dubias/tree/8256f190c9cccb72e16ad0d2827e057644f657df), under the included MIT license. The upstream README credits xqy2006/ModelTrace for algorithmic ideas and some original data.

- `shared/` contains the unmodified offline generator and scoring files. The only change is to `types.ts`, which retains the analysis and output interfaces and reduces Bank to the fields used for scoring. Upstream builds `rerank-wasm.ts` from its Rust rerank kernel with `sdk/scripts/build-rerank.ts`.
- `data/shared_detector.bin` is the frozen upstream detector, SHA-256 `3910a6041914fdcee18b55bbd7e210a1d59164087365d81e934023549a8b0a82`.
- `data/bank.json` retains `built_at` and each model's `id`, `display_name`, `family`, `family_name`, and `response_count`, in source order, from `data/unified_bank.json` (upstream SHA-256 `1968cc40427d4f6b437c7630975fe60e58eb010bd53ae15e325bf34eaaae7899`). This build covers 89 identities on 2026-12-22.
- `test-vector.json` retains `outputs` and the first three `expected.results` of the first case in `sdk/conformance/analyze.json`. Only the test suite uses this file.

The main process sends synthetic challenges directly to the selected configured API. The worker loads only the pinned data and scores replies offline. No upstream client, update mechanism or telemetry is included. The closed-set scores measure similarity within this particular bank and do not establish model identity, correctness, or reasoning effort.
