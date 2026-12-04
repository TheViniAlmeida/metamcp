/**
 * Our release workflow (`vini-release.yml`) publishes the deploy image only
 * from a `v*` tag, never as :latest, with build provenance. Action pinning is
 * covered for every workflow by supply-chain-pinning.test.ts.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const source = readFileSync(
  path.resolve(
    import.meta.dirname,
    "../../../.github/workflows/vini-release.yml",
  ),
  "utf8",
);

const onSection = (): string => {
  const start = source.search(/^on:\s*$/m);
  const end = source.search(/^concurrency:\s*$/m);
  return source.slice(start, end);
};

describe("vini-release.yml", () => {
  it("triggers on v* tags and manual dispatch, never on a branch or pull request", () => {
    const on = onSection();
    expect(on).toMatch(/push:\s*\n\s+tags:\s*\n\s+- "v\*"/);
    expect(on).toContain("workflow_dispatch:");
    expect(on).not.toMatch(/branches/);
    expect(on).not.toMatch(/pull_request/);
  });

  it("runs the publish job only for a v* tag ref", () => {
    expect(source).toMatch(/if: startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  });

  it("tags the image with the git tag and never as latest", () => {
    expect(source).toMatch(/latest=false/);
    const tagLines = source
      .split("\n")
      .filter((l) => l.trimStart().startsWith("type="));
    expect(tagLines.map((l) => l.trim())).toEqual(["type=ref,event=tag"]);
    expect(source).toContain("IMAGE: ghcr.io/thevinialmeida/metamcp");
  });

  it("attests build provenance for the pushed digest", () => {
    expect(source).toContain("actions/attest-build-provenance@");
    expect(source).toContain(
      "subject-digest: ${{ steps.build.outputs.digest }}",
    );
    expect(source).toContain("attestations: write");
    expect(source).toContain("id-token: write");
  });
});
