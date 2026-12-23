import type { Command, Session } from "../../../../protocol/src/index.ts";

type Capability = Session["capabilities"][number];

const phoneCommands = [
  "compact",
  "copy",
  "help",
  "model",
  "name",
  "new",
  "quit",
  "resume",
  "session",
  "settings",
  "thinking",
];
export function availableCommands(commands: Capability[]): Capability[] {
  return [
    ...commands.filter(({ name }) => !phoneCommands.includes(name)),
    ...phoneCommands.map((name) => ({ name, supported: true })),
  ];
}

const localActions = new Set(phoneCommands.filter((name) => name !== "compact"));
export function phoneActionName(text: string) {
  const name = text.startsWith("/") ? text.trimEnd().slice(1).toLowerCase() : "";
  return localActions.has(name) ? name : undefined;
}

export function slashQuery(text: string): string | undefined {
  return /^\/([^\s/]*)$/.exec(text)?.[1]?.toLowerCase();
}

export function matchingCommands(text: string, commands: Capability[]): Capability[] {
  const query = slashQuery(text);
  if (query === undefined) return [];
  return commands
    .filter((command) => command.name.toLowerCase().startsWith(query))
    .sort(
      (a, b) =>
        Number(b.supported) - Number(a.supported) || a.name.localeCompare(b.name),
    );
}

export function composerCommand(
  text: string,
  images: string[],
  commands: Capability[],
): Command {
  if (text === "/") throw new Error("Choose a slash command first.");
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return { action: "message", text, images };
  const name = match[1]!.toLowerCase();
  if (phoneCommands.includes(name)) {
    if (images.length)
      throw new Error("Remove attached images before running a slash command.");
    const args = match[2]?.trim() ?? "";
    if (!args && name === "compact") return { action: "compact" };
    if (name === "name") {
      if (args.length > 160) throw new Error("Use a name up to 160 characters.");
      return { action: "rename", name: args };
    }
    if (name === "model") {
      const split = args.indexOf("/");
      if (split < 1 || split === args.length - 1)
        throw new Error("Use /model provider/model.");
      return {
        action: "model",
        provider: args.slice(0, split),
        model: args.slice(split + 1),
      };
    }
    if (name === "thinking") {
      const level = args.toLowerCase();
      switch (level) {
        case "off":
        case "minimal":
        case "low":
        case "medium":
        case "high":
        case "xhigh":
          return { action: "thinking", level };
        default:
          throw new Error(
            "Choose a thinking level: off, minimal, low, medium, high or xhigh.",
          );
      }
    }
    throw new Error("Use /" + name + " without arguments.");
  }
  const command = commands.find((command) => command.name === name);
  if (!command) throw new Error(`Unknown command /${name}.`);
  if (!command.supported)
    throw new Error(command.reason || `/${name} is only available on your laptop.`);
  if (images.length)
    throw new Error("Remove attached images before running a slash command.");
  if (name === "reload") {
    if (match[2]?.trim()) throw new Error("Use /reload without arguments.");
    return { action: "reload" };
  }
  return { action: "slash", name, args: match[2] ?? "" };
}
