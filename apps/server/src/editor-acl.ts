import { execFileSync } from "node:child_process";
import { windowsPowerShell } from "@terret/platform";

// Replace the whole list rather than editing it: a new folder can start with explicit
// entries, such as Administrators and SYSTEM for an elevated account, that granting and
// removing inheritance would keep. SetAccessControl writes only the access list, so it
// needs no privilege beyond owning the item. Links are refused before anything changes.
const script = `$ErrorActionPreference = 'Stop'
$path = $env:TERRET_ACL_PATH
$directory = $env:TERRET_ACL_DIRECTORY -eq '1'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sddl = if ($directory) { "D:P(A;OICI;FA;;;$sid)" } else { "D:P(A;;FA;;;$sid)" }
$item = Get-Item -LiteralPath $path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked editor path' }
if ($directory -ne $item.PSIsContainer) { throw 'Unexpected editor path type' }
$acl = if ($directory) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
$acl.SetSecurityDescriptorSddlForm($sddl, 'Access')
if ($directory) { [IO.Directory]::SetAccessControl($path, $acl) } else { [IO.File]::SetAccessControl($path, $acl) }
# Compare SIDs, not SDDL text: SDDL abbreviates some accounts, such as the built-in Administrator (LA).
# .NET reads the ACL without Get-Acl, whose module fails to load when PowerShell 7 started Terret.
$now = if ($directory) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }
$rules = @($now.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
$inherit = if ($directory) { 'ContainerInherit, ObjectInherit' } else { 'None' }
if (-not $now.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') { throw 'Unexpected editor ACL' }`;

/** Restrict an editor folder or file to the current Windows account. */
export function protectEditorPath(path: string, directory: boolean) {
  if (process.platform !== "win32") return;
  try {
    execFileSync(windowsPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, TERRET_ACL_PATH: path, TERRET_ACL_DIRECTORY: directory ? "1" : "0" },
      stdio: ["ignore", "ignore", "pipe"], windowsHide: true, timeout: 15000,
    });
  } catch (cause) {
    // PowerShell's own message stays in the cause, so a failure says why.
    throw new Error("External editing is unavailable because Terret could not secure the temporary editor folder or receipt for your Windows account.", { cause });
  }
}
