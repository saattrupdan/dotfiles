import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SERVER = "elevenlabs";

export default function (pi: ExtensionAPI) {
	let enabled = false;

	const disconnect = () => {
		if (!enabled) return;
		pi.unregisterMcpServer(SERVER);
		enabled = false;
	};

	pi.on("session_shutdown", disconnect);
	pi.registerCommand(SERVER, {
		description: "Toggle ElevenLabs MCP for this session",
		async handler(args, ctx) {
			if (args.trim()) {
				ctx.ui.notify("Usage: /elevenlabs", "warning");
				return;
			}
			if (enabled) {
				disconnect();
				ctx.ui.notify("ElevenLabs MCP disabled.", "info");
				return;
			}
			if (!pi.getCommands().some(({ name, source }) => name === "mcp" && source === "extension")) {
				ctx.ui.notify("MCP is disabled for this Pi run.", "warning");
				return;
			}
			pi.registerMcpServer(SERVER, {
				url: "https://api.elevenlabs.io/v1/mcp",
				exposure: "codemode",
			});
			enabled = true;
			ctx.ui.notify("Connecting to ElevenLabs MCP…", "info");
		},
	});
}
