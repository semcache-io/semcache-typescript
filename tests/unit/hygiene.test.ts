import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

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
