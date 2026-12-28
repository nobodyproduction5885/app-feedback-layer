# Development integration

Run `npm run demo` with the GitHub provider token unset. The default local service is [127.0.0.1 on port 3178](http://127.0.0.1:3178/). Check the printed address if you set a different port. Demo data defaults to `.runtime/demo` unless the data directory is overridden.

Approve only the exact origin of a disposable page. Use the [demo page](../src/public/demo.html) and [SDK](../src/public/feedback-sdk.js) as the reference for `window.FeedbackLayer.install`. Review the project identifier, service URL and development opt-in first.

Attach one fictional annotation. Reload the target and inspect its resolution before exporting any record. A successful capture does not establish that an anchor still resolves after a layout change. Keep issue promotion disabled during this exercise. See [security guidance](../SECURITY.md).

Check the [version 1 development contract](DEVELOPMENT_INTEGRATION_CONTRACT_V1.md) for the versioned endpoints, SDK digest and integration limits.
