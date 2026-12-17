import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function resolveTargetUrl(file) {
  const artifactRoot = process.env.DSH_CACHE_HELPER_TEST_ARTIFACT;
  if (artifactRoot) {
    return pathToFileURL(join(resolve(artifactRoot), 'lib', file));
  }
  return new URL(`../src/${file}`, import.meta.url);
}

export function importTarget(file) {
  return import(resolveTargetUrl(file).href);
}
