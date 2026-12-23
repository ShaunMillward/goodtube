// The version must be MAJOR.MINOR.PATCH and agree in the three places it lives, so a forgotten bump fails the tests
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { expect } from "./expect.js";

const read = f => readFileSync(new URL("../" + f, import.meta.url), "utf8");
const appVersion = (read("app.js").match(/const VERSION = "([^"]+)"/) || [])[1];

describe("version number", () => {
  it("is three numbers, major.minor.patch", () => {
    expect(/^\d+\.\d+\.\d+$/.test(appVersion)).toBe(true);
  });
  it("matches the service worker's cache name, so phones fetch the new files", () => {
    expect((read("sw.js").match(/const C = "goodtube-([^"]+)"/) || [])[1]).toBe(appVersion);
  });
  it("matches the newest CHANGELOG entry", () => {
    expect((read("CHANGELOG.md").match(/^## \[([^\]]+)\]/m) || [])[1]).toBe(appVersion);
  });
});
