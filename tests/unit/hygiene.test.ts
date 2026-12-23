import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

const BANNED_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "Envelope v1", regex: /envelope\s*v1/i },
  { label: "UUIDv7", regex: /uuidv7/i },
  { label: "data-plane", regex: /data[-_ ]plane/i },
  { label: "control-plane", regex: /control[-_ ]plane/i },
  { label: "cell_id", regex: /cell[-_]id/i },
  { label: "Jev", regex: /\bjev\b/i },
  { label: "embeddings", regex: /\bembedding(?:s)?\b/i },
  { label: "pgvector", regex: /pgvector/i },
  { label: "ONNX", regex: /\bonnx\b/i },
  { label: "cross-encoder", regex: /cross[-_ ]encoder/i },
  { label: "CAS acronym", regex: /\bCAS\b/ },
  { label: "local-stack", regex: /local[-_ ]stack/i },
  { label: "oonga-studio", regex: /oonga-studio/i },
  { label: "/v1/operator", regex: /\/v1\/operator/i },
  { label: "tiny_dense", regex: /tiny_dense/i },
  { label: "shortlist_k", regex: /shortlist_k/i },
  { label: "none_probability", regex: /none_probability/i },
  { label: "vector database", regex: /vector\s+database/i },
  { label: "semantic judge", regex: /semantic\s+judge/i },
  { label: "Redis glob", regex: /redis\s+glob/i },
  { label: "soft-delete", regex: /soft[-_ ]delete/i },
  { label: "keyset-paginated", regex: /keyset[-_ ]paginated/i },
];

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe("public repository hygiene", () => {
  it("should contain zero proprietary or internal terminology across src/, tests/, README.md, package.json, testdata/, LICENSE, and .github/", () => {
    const testFiles = walkFiles(resolve(REPO_ROOT, "tests")).filter(
      (p) => !p.endsWith("hygiene.test.ts"),
    );
    const filesToScan = [
      ...walkFiles(resolve(REPO_ROOT, "src")),
      ...testFiles,
      ...walkFiles(resolve(REPO_ROOT, "testdata")),
      ...walkFiles(resolve(REPO_ROOT, ".github")),
      resolve(REPO_ROOT, "README.md"),
      resolve(REPO_ROOT, "LICENSE"),
      resolve(REPO_ROOT, "package.json"),
      resolve(REPO_ROOT, "tsconfig.json"),
      resolve(REPO_ROOT, "tsconfig.typecheck.json"),
    ];
    expect(filesToScan.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of filesToScan) {
      const content = readFileSync(filePath, "utf-8");
      const rel = relative(REPO_ROOT, filePath);
      for (const { label, regex } of BANNED_PATTERNS) {
        if (regex.test(content)) {
          violations.push(`${rel}: matched banned term '${label}'`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("should enforce zero runtime dependencies, public repo metadata, and zero Node-only imports in src/", () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf-8")) as {
      name: string;
      version: string;
      license: string;
      dependencies?: Record<string, string>;
      repository?: { url?: string };
      homepage?: string;
      exports?: Record<string, unknown>;
      files?: string[];
    };

    expect(pkg.name).toBe("@semcache/sdk");
    expect(pkg.version).toBe("0.4.0");
    expect(pkg.license).toBe("MIT");
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.repository?.url).toBe("git+https://github.com/semcache-io/semcache-typescript.git");
    expect(pkg.homepage).toBe("https://semcache.io");
    expect(pkg.exports).toHaveProperty(".");
    expect(pkg.exports).toHaveProperty("./crypto");
    expect(pkg.exports).toHaveProperty("./ai-sdk");
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);

    const srcFiles = walkFiles(resolve(REPO_ROOT, "src"));
    expect(srcFiles.length).toBeGreaterThan(0);
    for (const filePath of srcFiles) {
      const content = readFileSync(filePath, "utf-8");
      expect(content).not.toMatch(/from\s+["']node:/);
    }
  });
});
