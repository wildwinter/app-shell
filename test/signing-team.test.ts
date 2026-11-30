// Which team signed this copy: reading codesign's description, finding the
// bundle, and deciding whether the copy must be updated by hand.
import { describe, expect, it } from "vitest";
import { bundleOf, needsManualUpdate, parseTeamId, readSigningTeam } from "../src/signing-team.js";

const SIGNED = [
  "Executable=/Applications/Patterpad.app/Contents/MacOS/Patterpad",
  "Identifier=com.patterkit.patterpad",
  "Format=app bundle with Mach-O thin (arm64)",
  "Authority=Developer ID Application: Someone (ABCDE12345)",
  "Authority=Developer ID Certification Authority",
  "Authority=Apple Root CA",
  "TeamIdentifier=ABCDE12345",
  "Sealed Resources version=2 rules=13 files=412",
].join("\n");

describe("parseTeamId", () => {
  it("reads the Team ID from codesign's description", () => {
    expect(parseTeamId(SIGNED)).toBe("ABCDE12345");
  });
  it("is null for an ad-hoc signature", () => {
    expect(parseTeamId("Identifier=x\nSignature=adhoc\nTeamIdentifier=not set\n")).toBeNull();
  });
  it("is null when there's no description at all", () => {
    expect(parseTeamId("code object is not signed at all")).toBeNull();
  });
  it("doesn't take the Team ID from the Authority line", () => {
    expect(parseTeamId("Authority=Developer ID Application: Someone (ABCDE12345)\n")).toBeNull();
  });
});

describe("bundleOf", () => {
  it("finds the bundle an executable is inside", () => {
    expect(bundleOf("/Applications/Patterpad.app/Contents/MacOS/Patterpad")).toBe("/Applications/Patterpad.app");
  });
  it("takes the outermost app when a helper is nested in it", () => {
    expect(bundleOf("/A/Outer.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper"))
      .toBe("/A/Outer.app/Contents/Frameworks/Helper.app");
  });
  it("leaves a bare executable alone", () => {
    expect(bundleOf("/usr/local/bin/tool")).toBe("/usr/local/bin/tool");
  });
});

describe("needsManualUpdate", () => {
  it("is true only for a copy signed by a retired team", () => {
    expect(needsManualUpdate("OLDTEAM123", ["OLDTEAM123"])).toBe(true);
    expect(needsManualUpdate("NEWTEAM123", ["OLDTEAM123"])).toBe(false);
  });
  it("is false when the team can't be read, so updating carries on as normal", () => {
    expect(needsManualUpdate(null, ["OLDTEAM123"])).toBe(false);
  });
  it("is false when the app names no retired team", () => {
    expect(needsManualUpdate("OLDTEAM123", [])).toBe(false);
  });
});

describe("readSigningTeam", () => {
  it("never rejects: a path that isn't code gives null", async () => {
    await expect(readSigningTeam("/nonexistent/Nothing.app/Contents/MacOS/Nothing")).resolves.toBeNull();
  });
});
