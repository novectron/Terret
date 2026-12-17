import type { HarnessPresentation } from "@terret/protocol";

type Commands = HarnessPresentation["configurationCommands"];

export function configurationAction(commands: Commands, name: string | undefined, argument: string) {
  const command = commands?.find(command => command.name === name);
  if (!argument || argument.toLowerCase() === command?.argument) return command?.section;
}
