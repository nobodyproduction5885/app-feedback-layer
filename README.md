# Feedback Layer

**Developer tool** · Source under review

Attach feedback to UI elements and review it through a local feedback service.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Try a small example

Start with [`examples/app-capability-manifest.feedback-layer.json`](examples/app-capability-manifest.feedback-layer.json).

Follow the [local demo and SDK guide](docs/API.md). Compare the sample capability manifest with its schema. Use a staged page, approve its origin and attach one comment. Check that the anchor resolves after a reload.

## Scope and data

The demo uses a local service. Use a sample page and review the approved origins before collecting feedback. Full project verification expects additional documents.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the full command list. Start in a clean checkout at the repository root.

```sh
npm test
```

Use the included tests and [SDK examples](docs/API.md) to check a fictional report. The `review:owner` and `manifest` commands refer to tools outside this checkout. A test run leaves owner review and packaging unverified.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[Source-available evaluation](LICENSE) applies to the original project material. Third-party components retain their own terms.
