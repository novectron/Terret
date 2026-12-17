import { execFileSync } from "node:child_process";
import { windowsPowerShell } from "@terret/platform";

// The current user's SID and a path's access rules, by SID rather than SDDL text,
// which abbreviates some accounts (the built-in Administrator is "LA").
export const userSid = () => powershell("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value");

export function accessRules(path: string) {
  return powershell(`$path = $env:TERRET_TEST_PATH
$acl = if ([IO.Directory]::Exists($path)) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
$state = if ($acl.AreAccessRulesProtected) { 'protected' } else { 'inherits' }
$acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object {
  "$state $($_.IdentityReference.Value) $($_.AccessControlType) $($_.FileSystemRights) $($_.InheritanceFlags) inherited=$($_.IsInherited)"
}`, path).split(/\r?\n/).filter(Boolean);
}

function powershell(command: string, path = "") {
  return execFileSync(windowsPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8", env: { ...process.env, TERRET_TEST_PATH: path }, windowsHide: true,
  }).trim();
}
