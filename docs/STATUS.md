# Feedback Layer · Current scope

Attach feedback to UI elements and review it through a local feedback service.

The demo uses a local service. Use a sample page and review the approved origins before collecting feedback. Full project verification expects additional documents.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../examples/app-capability-manifest.feedback-layer.json). Compare the observed result with the expected behavior before relying on it.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Test references

- [`tests/anchor-resolver.test.mjs`](../tests/anchor-resolver.test.mjs)
- [`tests/attachment-validation.test.mjs`](../tests/attachment-validation.test.mjs)
- [`tests/dashboard-render.test.mjs`](../tests/dashboard-render.test.mjs)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.

## Public checks and release evidence

Run `npm run verify:source` for public documentation and the capability example. Run `npm test` separately. The [distribution verifier](../scripts/verify.mjs) also expects build evidence, the source manifest, architectural decisions and release plans. Those records must come from the corresponding build and review.
