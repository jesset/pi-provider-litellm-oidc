---
status: accepted
---

# Adapt one legacy provider registration to pi and omp without forking the catalog

pi and omp accept the same legacy registration entry point but differ in dynamic catalog callbacks, thinking metadata and message mutation semantics. Keep one gateway-derived model catalog and add omp-only fields to the same provider configuration, rather than migrating pi to native Provider objects or maintaining two independent catalogs.

## Decision

- Preserve pi's legacy `ProviderConfig`, OAuth callbacks, two-phase `refreshModels` and message replacement behavior.
- Add omp's `fetchDynamicModels(apiKey)` and `thinking` declarations through a focused adapter. Derive both runtimes' thinking metadata from the same `thinkingLevelMap`; omit `minimal` from omp's undeclared-level fallback because its Anthropic adaptive serializer maps that level to `low`.
- Publish only chat through omp's dynamic catalog. Its image/judge runner and invocation contracts differ from pi's `images`/`classifiers`, and directory visibility alone does not establish callable support.
- On omp, record the provider-reported cost through `sessionManager.appendModelUsage()` as a zero-token `model_usage` entry. Its `message_end` event exposes a detached snapshot and ignores message replacement, so the assistant message remains unchanged.
- Decode customer identity from the same access token used by custom pi image/classifier requests and merge caller headers at the final request boundary. Current-token customer and Bearer values take precedence over same-name caller headers.
- Complete legacy catalog entries with trusted `provider`, `api` and `baseUrl` fields when publishing pi's `ModelsStoreEntry`, whose contract requires full `AnyModel` entries. Reload still strips `baseUrl` and `headers`; storage typing does not become a request-routing trust channel.

## Considered Options

- **Migrate both runtimes to native Provider objects**: rejected because pi's existing legacy contract works across the audited versions and omp does not share that object model.
- **Maintain a separate omp catalog implementation**: rejected because duplicated capability aggregation and thinking derivation would drift.
- **Expose omp image/judge entries after a catalog-only prototype**: rejected because the actual runner invocation was not verified.
- **Treat omp `message_end` as a mutable message hook**: rejected after a real-process probe showed that returned replacement messages do not affect usage.

## Consequences

- The configuration file format stays unchanged, and pi retains its existing request and cost behavior.
- omp gains dynamic chat, adaptive effort, customer attribution and session-level provider cost accounting. It still has no session-header channel or supported non-chat invocation.
- Compatibility tests must execute real hosts and assert outbound requests and persisted usage records. Type checking and catalog visibility are not sufficient evidence.
