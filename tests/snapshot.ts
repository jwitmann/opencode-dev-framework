import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

const SNAPSHOT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "__snapshots__");

/** Absolute path of a fixture (relative to tests/__snapshots__/). */
function snapshotPath(fixture: string): string {
  return join(SNAPSHOT_ROOT, fixture);
}

/**
 * Compare full rendering-shaped text against a committed fixture
 * (plan 39). Normalization: tmpdir → `<tmp>`, exactly one trailing
 * newline. Bless locally with `vitest -u`; CI is compare-only.
 */
export function expectGolden(actual: string, fixture: string): void {
  const normalized = actual.replaceAll(tmpdir(), "<tmp>").replace(/\n*$/, "\n");
  expect(normalized).toMatchFileSnapshot(snapshotPath(fixture));
}
