import { isHarnessReady, type HarnessInfo, type HarnessProbe } from "@terret/protocol";

/** An agent may be usable without reporting an account. Setup takes priority over login. */
export function cliReadiness(harness?: HarnessInfo, probe?: HarnessProbe) {
  const ready = !!probe && isHarnessReady(probe);
  const signedIn = probe?.auth.state === "signed-in";
  const missing = probe?.installed === false;
  const required = probe?.setup?.prerequisite?.required ? probe.setup.prerequisite : undefined;
  const terminalLogin = !!(probe?.terminalLogin || harness?.terminalCommands.login.length);
  const signedOut = probe?.auth.state === "signed-out";
  const needsLogin = !!probe?.installed && !required && (signedOut || !ready && !signedIn && !!probe.terminalLogin);
  return {
    ready, signedIn, signedOut, missing, required, needsLogin, terminalLogin,
    switchAccount: !!probe?.installed && !required && signedIn && terminalLogin,
    canInstall: missing && !required && !!probe.setup?.command?.length,
    instructions: missing && !required ? harness?.installInstructionsUrl : undefined,
  };
}
