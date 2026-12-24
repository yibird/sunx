import { expect, test } from "bun:test";
import {
  checkNpmIdentity,
  isAlreadyPublished,
  parsePublishArgs,
  publishCommand,
} from "./publish.ts";

const name = "@sunxjs/cli";
const version = "0.0.4";

test("rehearsal passes --dry-run and a single dist-tag to Bun", () => {
  const cmd = publishCommand(parsePublishArgs(["--dry-run", "--tag=next"]));
  expect(cmd.slice(0, 2)).toEqual([process.execPath, "publish"]);
  expect(cmd).toContain("--dry-run");
  expect(cmd.slice(-2)).toEqual(["--tag", "next"]);
  expect(publishCommand(parsePublishArgs([]))).not.toContain("--dry-run");
  expect(publishCommand(parsePublishArgs([]))).not.toContain("--tag");
});

test("typos, unsupported options and malformed tags cannot start a release", () => {
  for (const args of [
    ["--dryrun"],
    ["--provenance"],
    ["--tag="],
    ["--tag=next --foo"],
    ["--tag=a", "--tag=b"],
  ]) {
    expect(() => parsePublishArgs(args)).toThrow();
  }
});

test("missing or rejected npm identity stops publication without logging credentials", async () => {
  const token = "synthetic-test-value";
  let calls = 0;
  const rejected = async () => {
    calls++;
    return new Response(null, { status: 401 });
  };
  await expect(checkNpmIdentity(undefined, rejected)).rejects.toThrow("NPM_TOKEN");
  expect(calls).toBe(0);
  await expect(checkNpmIdentity(token, rejected)).rejects.toThrow("HTTP 401");
  expect(calls).toBe(1);
  await checkNpmIdentity(token, async (url, init) => {
    expect(url).toBe("https://registry.npmjs.org/-/whoami");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${token}`);
    return Response.json({ username: "release-test" });
  });
});

test("only a matching version is skipped and only a 404 permits publication", async () => {
  expect(
    await isAlreadyPublished(name, version, async () => Response.json({ name, version })),
  ).toBe(true);
  expect(
    await isAlreadyPublished(name, version, async () => new Response(null, { status: 404 })),
  ).toBe(false);
  await expect(
    isAlreadyPublished(name, version, async () => Response.json({ name, version: "0.0.3" })),
  ).rejects.toThrow("Unexpected npm metadata");
  for (const status of [401, 403, 429, 503]) {
    await expect(
      isAlreadyPublished(name, version, async () => new Response(null, { status })),
    ).rejects.toThrow(`HTTP ${status}`);
  }
  await expect(
    isAlreadyPublished(name, version, async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow();
});
