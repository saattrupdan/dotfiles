import { open, stat } from "node:fs/promises";

export type Delivery = { file: string; session: string; offset: number; dev?: number; ino?: number };
export type PendingDelivery = { id: string; delivery: Delivery };
export async function captureDelivery(file: string, session: string): Promise<Delivery> {
	try {
		const info = await stat(file);
		return { file, session, offset: info.size, dev: info.dev, ino: info.ino };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return { file, session, offset: 0 };
	}
}
type Cursor = { delivery: Delivery; position: number; confirmed: boolean; invalid: boolean; identity?: { dev: number; ino: number } };
const marker = /^<!-- pi-remote-command:([0-9a-f-]{36}) -->\n/;

export class PersistenceVerifier {
	private cursors = new Map<string, Cursor>();
	private queue: Promise<unknown> = Promise.resolve();

	verify(pending: PendingDelivery[]): Promise<{ persisted: string[]; bytesRead: number }> {
		const work = this.queue.then(() => this.read(pending));
		this.queue = work.catch(() => {});
		return work;
	}

	private async read(pending: PendingDelivery[]) {
		const active = new Set(pending.map(item => item.id));
		for (const id of this.cursors.keys()) if (!active.has(id)) this.cursors.delete(id);
		const groups = new Map<string, Map<string, Cursor>>();
		for (const { id, delivery } of pending) {
			let cursor = this.cursors.get(id);
			if (!cursor || JSON.stringify(cursor.delivery) !== JSON.stringify(delivery)) {
				cursor = { delivery, position: delivery.offset, confirmed: false, invalid: false, identity: delivery.ino === undefined ? undefined : { dev: delivery.dev!, ino: delivery.ino } };
				this.cursors.set(id, cursor);
			}
			if (cursor.invalid) continue;
			const group = groups.get(delivery.file) ?? new Map<string, Cursor>();
			group.set(id, cursor);
			groups.set(delivery.file, group);
		}
		let bytesRead = 0;
		for (const [file, group] of groups) {
			const handle = await open(file, "r").catch(error => {
				if (error.code === "ENOENT") return undefined;
				throw error;
			});
			if (!handle) {
				for (const cursor of group.values()) {
					if (cursor.identity) { cursor.invalid = true; cursor.confirmed = false; }
				}
				continue;
			}
			try {
				const info = await handle.stat();
				for (const cursor of group.values()) {
					if ((cursor.identity && (info.ino !== cursor.identity.ino || info.dev !== cursor.identity.dev)) || info.size < cursor.position) {
						cursor.invalid = true;
						cursor.confirmed = false;
					}
					cursor.identity ??= { ino: info.ino, dev: info.dev };
				}
				const unread = [...group.values()].filter(cursor => !cursor.invalid && !cursor.confirmed);
				if (!unread.length) continue;
				let position = Math.min(...unread.map(cursor => cursor.position));
				let complete = position;
				let parts: Buffer[] = [];
				let length = 0;
				while (position < info.size) {
					const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, info.size - position));
					const result = await handle.read(buffer, 0, buffer.length, position);
					if (!result.bytesRead) break;
					bytesRead += result.bytesRead;
					let start = 0;
					for (let index = 0; index < result.bytesRead; index++) {
						if (buffer[index] !== 10) continue;
						const part = buffer.subarray(start, index);
						length += part.length;
						if (length <= 32 * 1024 * 1024) {
							parts.push(part);
							this.confirm(Buffer.concat(parts).toString("utf8"), complete, group);
						}
						complete = position + index + 1;
						parts = []; length = 0; start = index + 1;
					}
					const tail = buffer.subarray(start, result.bytesRead);
					length += tail.length;
					if (length <= 32 * 1024 * 1024) parts.push(tail);
					else parts = [];
					position += result.bytesRead;
				}
				const current = await stat(file);
				for (const cursor of group.values()) {
					if (current.ino !== info.ino || current.dev !== info.dev || current.size < info.size) {
						cursor.invalid = true; cursor.confirmed = false;
					} else if (!cursor.invalid) cursor.position = Math.max(cursor.position, complete);
				}
			} finally { await handle.close(); }
		}
		return { persisted: pending.filter(item => (this.cursors.get(item.id)?.confirmed && !this.cursors.get(item.id)?.invalid)).map(item => item.id), bytesRead };
	}

	private confirm(line: string, start: number, group: Map<string, Cursor>) {
		try {
			const entry = JSON.parse(line);
			if (entry.type !== "message" || entry.message?.role !== "user") return;
			const content: unknown = entry.message.content;
			const text = typeof content === "string" ? content : Array.isArray(content)
				? content.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
			const id = marker.exec(text)?.[1];
			const cursor = id ? group.get(id) : undefined;
			if (cursor && !cursor.invalid && start >= cursor.delivery.offset) cursor.confirmed = true;
		} catch { return; }
	}
}
