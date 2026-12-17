import { expect, it, onTestFinished } from "vitest";
import { codexLaunchCatalog, launchPermission, verifyPermissionChoice } from "../src/permissions.ts";
import { delegationPolicy } from "../src/delegation-permissions.ts";
import { connect } from "../src/connection.ts";
import { FakeCodex } from "./fake-codex.ts";

it("matches only an identical named profile without extra roots", () => {
  const parent = { mode: "custom", planMode: false,
    permissionReport: { mode: "custom", label: "Reviewers", profile: "reviewers", policy: { approvalPolicy: "on-request" } } } as const;
  const matches = (child: Parameters<typeof delegationPolicy.authority>[0]) =>
    delegationPolicy.matchesCustom!(parent, child, delegationPolicy.authority(parent), delegationPolicy.authority(child));
  expect(matches(parent)).toBe(true);
  expect(matches({ ...parent, permissionReport: { ...parent.permissionReport, profile: "other" } })).toBe(false);
  expect(matches({ ...parent, permissionReport: { ...parent.permissionReport, policy: { approvalPolicy: "never" } } })).toBe(false);
  expect(matches({ ...parent, extraRoots: ["C:/extra"] })).toBe(false);
});

it("validates native custom approval rules before producing launch parameters", () => {
  const choice = { kind: "custom", sandbox: "read-only", reviewer: "user" } as const;
  expect(() => launchPermission({ mode: "custom", nativePermission: {
    ...choice, approvalPolicy: { granular: { rules: true } },
  } })).toThrow();
  expect(launchPermission({ mode: "custom", nativePermission: { ...choice, approvalPolicy: "on-request" } }))
    .toMatchObject({ sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" });
});

it("offers named permission profiles alongside the existing presets", async () => {
  const fake = new FakeCodex().on("permissionProfile/list", () => ({ nextCursor: null, data: [
      { id: ":read-only", description: null, allowed: true }, { id: ":workspace", description: null, allowed: true },
      { id: ":danger-full-access", description: null, allowed: true }, { id: "reviewers", description: "Team review", allowed: true },
  ] }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const { launch } = await codexLaunchCatalog(rpc, "C:/work");
  expect(launch.permissionProfiles).toEqual([{ id: "reviewers", description: "Team review", disabledReason: undefined }]);
});

it("lists later profiles and feature flags, and stops validation when it finds the selected profile", async () => {
  const cursors: (string | null)[] = [];
  const fake = new FakeCodex().on("permissionProfile/list", ({ cursor }) => {
    cursors.push(cursor);
    if (!cursor) return { nextCursor: "second", data: [{ id: ":workspace", allowed: true }] };
    if (cursor === "second") return { nextCursor: "third", data: [{ id: "search", allowed: true }] };
    return { nextCursor: null, data: [{ id: "write", allowed: true }] };
  }).on("experimentalFeature/list", ({ cursor }) => cursor ? { data: [{ name: "second" }], nextCursor: null }
    : { data: [{ name: "first" }], nextCursor: "more" });
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const { launch } = await codexLaunchCatalog(rpc, "C:/work");
  expect(launch.permissionProfiles?.map(row => row.id)).toEqual(["search", "write"]);
  expect(launch.features).toEqual(["first", "second"]);
  expect(cursors.splice(0)).toEqual([null, "second", "third"]);
  await expect(verifyPermissionChoice(rpc, "C:/work", { mode: "custom", nativePermission: { kind: "profile", id: "search" } }))
    .resolves.toMatchObject({ permissions: "search" });
  expect(cursors).toEqual([null, "second"]);
});

it("reports permissionChoices when policy restricts choices", async () => {
  const fake = new FakeCodex().on("configRequirements/read", () => ({
    requirements: { allowedSandboxModes: ["read-only"], allowedApprovalsReviewers: ["user"] },
  }));
  const { rpc } = await connect(fake.connector);
  onTestFinished(() => rpc.close());
  const { launch } = await codexLaunchCatalog(rpc, "C:/work");
  expect(launch.permissionChoices).toEqual({ sandbox: ["read-only"], reviewer: ["user"] });
});
