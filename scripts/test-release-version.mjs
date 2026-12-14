#!/usr/bin/env node
/**
 * Fast release-tag compatibility gate.
 *
 * GitHub Actions tag filters are glob patterns, not regular expressions, so
 * the workflow can intentionally match a slightly wider tag shape and let this
 * script enforce the exact release contract before expensive tests run.
 */

import {
  releaseVersion,
  releaseVersionCompatibilityErrors,
} from "./release-package-lib.mjs";

const version = releaseVersion();
const errors = releaseVersionCompatibilityErrors(version);

if (errors.length) {
  console.error(`Release version ${version} is not publishable:`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`ok  release version ${version} matches package.json, manifest.json, and versions.json`);
