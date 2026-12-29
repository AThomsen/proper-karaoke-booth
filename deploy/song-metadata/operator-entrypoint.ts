import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Bundling shares import.meta.url across modules; imported operator CLIs must stay inert. */
export function isOperatorEntrypoint(moduleUrl: string, script: string, argument = process.argv[1]): boolean {
  return /^[a-z][a-z0-9-]{0,80}$/.test(script) && typeof argument === 'string' &&
    [script + '.ts', script + '.mjs'].includes(basename(argument)) && pathToFileURL(resolve(argument)).href === moduleUrl;
}
