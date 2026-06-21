// ch08/session.ts —— 极简 SessionManager。按 pi packages/coding-agent/src/core/session-manager.ts
// 的核心 API 同款实现：JSONL append-only、id/parentId 树、leaf 指针、延迟落盘。
//
// 故意省略：版本迁移、压缩、分支总结、自定义消息、label / session_info。

import { randomBytes, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const VERSION = 1;

export type SessionHeader = {
	type: "session";
	version: number;
	id: string;
	timestamp: string;
	cwd: string;
};

export type SessionEntry = {
	type: "message";
	id: string;
	parentId: string | null;
	timestamp: string;
	message: any;
};

type FileEntry = SessionHeader | SessionEntry;

function sessionDirFor(cwd: string): string {
	const encoded = cwd.replace(/[\\/]/g, "-");
	return join(homedir(), ".pi", "agent", "sessions", `--${encoded}--`);
}

function shortId(byId: Map<string, SessionEntry>): string {
	for (let i = 0; i < 100; i++) {
		const id = randomBytes(4).toString("hex");
		if (!byId.has(id)) return id;
	}
	return randomUUID();
}

function nowTimestamp(): string {
	return new Date().toISOString();
}

function parseEntries(text: string): FileEntry[] {
	const out: FileEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			/* skip malformed */
		}
	}
	return out;
}

export class MiniSession {
	private entries: SessionEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private leafId: string | null = null;
	private header!: SessionHeader;
	private filePath: string | undefined;
	private flushed = false;

	private constructor(cwd: string, filePath: string | undefined) {
		this.filePath = filePath;
		if (filePath && existsSync(filePath)) {
			this._load(filePath);
		} else {
			this._newHeader(cwd);
		}
	}

	// ───────── 静态构造 ─────────
	static create(cwd: string): MiniSession {
		const dir = sessionDirFor(cwd);
		mkdirSync(dir, { recursive: true });
		const ts = nowTimestamp();
		const file = join(dir, `${ts.replace(/[:.]/g, "-")}_${randomUUID()}.jsonl`);
		return new MiniSession(cwd, file);
	}

	static open(file: string): MiniSession {
		return new MiniSession(process.cwd(), file);
	}

	static continueRecent(cwd: string): MiniSession {
		const dir = sessionDirFor(cwd);
		if (!existsSync(dir)) return MiniSession.create(cwd);
		const files = readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl"))
			.sort();
		if (files.length === 0) return MiniSession.create(cwd);
		return MiniSession.open(join(dir, files[files.length - 1]));
	}

	static inMemory(cwd: string = process.cwd()): MiniSession {
		return new MiniSession(cwd, undefined);
	}

	// ───────── append / branch ─────────
	appendMessage(message: any): string {
		const id = shortId(this.byId);
		const entry: SessionEntry = {
			type: "message",
			id,
			parentId: this.leafId,
			timestamp: nowTimestamp(),
			message,
		};
		this.entries.push(entry);
		this.byId.set(id, entry);
		this.leafId = id;
		this._persist(entry);
		return id;
	}

	buildContext(): any[] {
		if (this.leafId === null) return [];
		const path: SessionEntry[] = [];
		let cur = this.byId.get(this.leafId);
		while (cur) {
			path.unshift(cur);
			cur = cur.parentId ? this.byId.get(cur.parentId) : undefined;
		}
		return path.map((e) => e.message);
	}

	branch(id: string): void {
		if (!this.byId.has(id)) throw new Error(`Entry ${id} not found`);
		this.leafId = id;
	}

	resetLeaf(): void {
		this.leafId = null;
	}

	getLeafId(): string | null {
		return this.leafId;
	}
	getEntries(): SessionEntry[] {
		return this.entries.slice();
	}
	getFile(): string | undefined {
		return this.filePath;
	}
	getHeader(): SessionHeader {
		return this.header;
	}

	// ───────── internal ─────────
	private _newHeader(cwd: string): void {
		this.header = {
			type: "session",
			version: VERSION,
			id: randomUUID(),
			timestamp: nowTimestamp(),
			cwd,
		};
		this.entries = [];
		this.byId.clear();
		this.leafId = null;
		this.flushed = false;
	}

	private _load(filePath: string): void {
		const content = readFileSync(filePath, "utf-8");
		const fileEntries = parseEntries(content);
		const header = fileEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		if (!header) {
			// 损坏文件——按新文件处理
			this._newHeader(process.cwd());
			return;
		}
		this.header = header;
		this.entries = [];
		this.byId.clear();
		this.leafId = null;
		for (const e of fileEntries) {
			if (e.type !== "message") continue;
			this.entries.push(e);
			this.byId.set(e.id, e);
			this.leafId = e.id;
		}
		this.flushed = true;
	}

	private _persist(entry: SessionEntry): void {
		if (!this.filePath) return;
		const hasAssistant = this.entries.some((e) => e.message?.role === "assistant");
		if (!hasAssistant) {
			// 还没拿到 assistant，暂不落盘
			return;
		}
		if (!this.flushed) {
			const lines = [
				JSON.stringify(this.header),
				...this.entries.map((e) => JSON.stringify(e)),
			];
			writeFileSync(this.filePath, lines.join("\n") + "\n");
			this.flushed = true;
		} else {
			appendFileSync(this.filePath, JSON.stringify(entry) + "\n");
		}
	}
}
