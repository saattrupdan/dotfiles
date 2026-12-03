/** Main and replayed bash rows share their native rendering and collapsed status. */
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bashToolRenderers } from "../_tool-display/catalog.ts";

export default function (pi: ExtensionAPI) {
	const native = createBashToolDefinition(process.cwd());
	pi.registerTool({ ...native, ...bashToolRenderers,
		execute(id, params, signal, onUpdate, ctx) {
			if (params.command.includes("\0")) return Promise.resolve({ content: [{ type: "text" as const, text: "Invalid command: literal NUL bytes cannot be passed to bash. Use a literal backslash escape instead." }], details: undefined, isError: true });
			return native.execute(id, params, signal, onUpdate, ctx);
		},
	});
}
