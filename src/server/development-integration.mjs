import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ATTACHMENT_BYTES, sha256, stableStringify } from './utils.mjs';

export const DEVELOPMENT_INTEGRATION_PROTOCOL = 'feedback-layer.development-integration@1';
export const DEVELOPMENT_INTEGRATION_PROTOCOL_VERSION = 1;
export const DEVELOPMENT_INTEGRATION_JSON_ROUTE = '/integration/feedback-layer.development@1.json';
export const DEVELOPMENT_INTEGRATION_SDK_ROUTE = '/integration/feedback-layer.development@1.js';
export const FEEDBACK_LAYER_APPLICATION_VERSION = '0.3.0';
export const RESOLUTION_CANDIDATE_LIMIT = 200;
export const RESOLUTION_SCAN_LIMIT = 2_000;

const SDK_CONTRACT_MARKER = 'null /* __FEEDBACK_LAYER_DEVELOPMENT_CONTRACT__ */';
const DEFAULT_SDK_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/feedback-sdk.js');

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export const DEVELOPMENT_INTEGRATION_CONTRACT = deepFreeze({
  protocol: DEVELOPMENT_INTEGRATION_PROTOCOL,
  protocolVersion: DEVELOPMENT_INTEGRATION_PROTOCOL_VERSION,
  application: {
    name: 'Feedback Layer',
    version: FEEDBACK_LAYER_APPLICATION_VERSION,
  },
  sdk: {
    route: DEVELOPMENT_INTEGRATION_SDK_ROUTE,
    global: 'FeedbackLayer',
  },
  methods: {
    install: 'install',
    completeResolutionChallenge: 'completeResolutionChallenge',
    inspectTarget: 'inspectTarget',
  },
  requirements: {
    developmentOnly: true,
    loopbackService: true,
    exactOrigin: true,
    activeProject: true,
    minimumConsumerProtocol: DEVELOPMENT_INTEGRATION_PROTOCOL_VERSION,
  },
  attributes: {
    semanticId: 'data-feedback-id',
    applicationAnchor: 'data-feedback-anchor',
    private: 'data-feedback-private',
    redact: 'data-feedback-redact',
  },
  limits: {
    attachmentBytes: MAX_ATTACHMENT_BYTES,
    resolutionCandidates: RESOLUTION_CANDIDATE_LIMIT,
    resolutionScanElements: RESOLUTION_SCAN_LIMIT,
  },
});

export async function loadDevelopmentIntegration({ sdkPath = DEFAULT_SDK_PATH } = {}) {
  const reviewedSource = await fs.readFile(sdkPath, 'utf8');
  const markerCount = reviewedSource.split(SDK_CONTRACT_MARKER).length - 1;
  if (markerCount !== 1) {
    throw new Error('The reviewed Feedback Layer SDK must contain exactly one development-contract marker.');
  }

  const sdkSource = reviewedSource.replace(SDK_CONTRACT_MARKER, stableStringify(DEVELOPMENT_INTEGRATION_CONTRACT));
  const sdkBytes = Buffer.from(sdkSource, 'utf8');
  const contract = {
    ...DEVELOPMENT_INTEGRATION_CONTRACT,
    sdk: {
      ...DEVELOPMENT_INTEGRATION_CONTRACT.sdk,
      byteLength: sdkBytes.length,
      sha256: sha256(sdkBytes),
    },
  };
  const contractBytes = Buffer.from(stableStringify(contract), 'utf8');
  return Object.freeze({ contract: deepFreeze(contract), contractBytes, sdkBytes });
}
