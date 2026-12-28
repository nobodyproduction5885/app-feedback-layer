# Feedback Layer development integration v1

Use the [local demo](API.md) with a disposable project and synthetic feedback. The service only accepts loopback connections. Approve the exact page origin before loading the SDK. Do not expose the service through a public proxy or embed the SDK in a production page.

## Verify a client

1. Read `/integration/feedback-layer.development@1.json` from the running service. Check the protocol, application version and development requirements below.
2. Fetch the SDK at the path in `sdk.route`. Compare its byte length and SHA-256 digest with this contract **before** loading it. The server inserts the contract into the [SDK template](../src/public/feedback-sdk.js), so the file on disk has different bytes.
3. Stop if the protocol or digest differs. A request for an unsupported version such as `/integration/feedback-layer.development@2.json` returns HTTP 404 with code `UNSUPPORTED_INTEGRATION_VERSION`.

## Reference response

The following values come from the [server implementation](../src/server/development-integration.mjs). Run `npm test` to verify the response, served SDK, cache policy and loopback restrictions.

```json
{
  "protocol": "feedback-layer.development-integration@1",
  "protocolVersion": 1,
  "application": {
    "name": "Feedback Layer",
    "version": "0.3.0"
  },
  "sdk": {
    "route": "/integration/feedback-layer.development@1.js",
    "global": "FeedbackLayer",
    "byteLength": 68832,
    "sha256": "d37bc5aa9eec44173d3e00ac8b5b4bc3dcbf47dee1c661b5d4ffc173f0a4fc29"
  },
  "methods": {
    "install": "install",
    "completeResolutionChallenge": "completeResolutionChallenge",
    "inspectTarget": "inspectTarget"
  },
  "requirements": {
    "developmentOnly": true,
    "loopbackService": true,
    "exactOrigin": true,
    "activeProject": true,
    "minimumConsumerProtocol": 1
  },
  "attributes": {
    "semanticId": "data-feedback-id",
    "applicationAnchor": "data-feedback-anchor",
    "private": "data-feedback-private",
    "redact": "data-feedback-redact"
  },
  "limits": {
    "attachmentBytes": 5242880,
    "resolutionCandidates": 200,
    "resolutionScanElements": 2000
  }
}
```
