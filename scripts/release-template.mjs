import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function prepare(_config, { cwd, nextRelease }) {
  const path = join(cwd, 'examples/github-template/.github/workflows/script-auditor.yml');
  const template = await readFile(path, 'utf8');
  const pin = /^(\s*- uses: cihanandac\/script-auditor@)v[\w.-]+$/gm;
  if ([...template.matchAll(pin)].length !== 1) {
    throw new Error(`Expected exactly one script-auditor release pin in ${path}`);
  }
  await writeFile(path, template.replace(pin, `$1${nextRelease.gitTag}`));
}
