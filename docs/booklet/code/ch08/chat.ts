// ch08/chat.ts —— 用 MiniSession 把 ch06 的循环跑成"可恢复"对话。
// 跑法（已 export PI_BASE_URL/PI_API_KEY/PI_MODEL）:
//   tsx chat.ts          # 进入 REPL，第二次启动会自动接着上次

import { createInterface } from "node:readline";
import { streamOpenAI, type AssistantMessage } from "../ch02/hello.js";
import { makeCodingTools } from "../ch05/tools.js";
import { type RuntimeTool } from "../ch06/loop.js";
import { buildToolsParam } from "../ch04/tools.js";
import { MiniSession } from "./session.js";

const baseUrl = process.env.PI_BASE_URL;
const apiKey = process.env.PI_API_KEY;
const model = process.env.PI_MODEL;
if (!baseUrl || !apiKey || !model) {
	console.error("请设置 PI_BASE_URL / PI_API_KEY / PI_MODEL");
	process.exit(1);
}

const SYSTEM = `你是一个能调用 read/bash/edit/write 工具的中文助手。回答简短。`;

// ──────────────────── 从 messages 数组跑一轮 ────────────────────
async function runOneTurn(messages: any[], tools: RuntimeTool[]): Promise<any[]> {
	const newEntries: any[] = [];
	let next = [...messages];

	let turn = 0;
	while (turn < 25) {
		turn++;
		// 调一次模型
		let final: AssistantMessage | undefined;
		for await (const ev of streamOpenAI({
			baseUrl: baseUrl!,
			apiKey: apiKey!,
			model: model!,
			messages: next,
			tools: buildToolsParam(tools),
		})) {
			if (ev.delta) process.stdout.write(ev.delta);
			if (ev.done) final = ev.done;
		}
		if (!final) throw new Error("无响应");

		const assistantMsg = {
			role: "assistant",
			content: final.content || null,
			tool_calls:
				final.tool_calls.length > 0
					? final.tool_calls.map((tc) => ({
							id: tc.id,
							type: "function" as const,
							function: { name: tc.name, arguments: tc.arguments },
						}))
					: undefined,
		};
		next.push(assistantMsg);
		newEntries.push(assistantMsg);

		if (final.tool_calls.length === 0) {
			console.log();
			break;
		}

		// 并行执行（简化：按 ch06 同样规则）
		const sequential = final.tool_calls.some((tc) => {
			const t = tools.find((x) => x.name === tc.name);
			return t?.executionMode === "sequential";
		});

		const results: { tc: any; text: string; isError: boolean }[] = [];
		if (sequential) {
			for (const tc of final.tool_calls) {
				const tool = tools.find((x) => x.name === tc.name);
				let text = "",
					isError = false;
				try {
					const args = JSON.parse(tc.arguments || "{}");
					if (!tool) {
						text = `Tool "${tc.name}" not found`;
						isError = true;
					} else {
						const out: any = await tool.execute(args);
						text = typeof out === "string" ? out : (out.text ?? "");
					}
				} catch (err: any) {
					text = `Error: ${err?.message ?? err}`;
					isError = true;
				}
				console.log(`\n[tool] ${tc.name} -> ${text.slice(0, 80).replace(/\n/g, "\\n")}`);
				results.push({ tc, text, isError });
			}
		} else {
			const ps = final.tool_calls.map(async (tc) => {
				const tool = tools.find((x) => x.name === tc.name);
				let text = "",
					isError = false;
				try {
					const args = JSON.parse(tc.arguments || "{}");
					if (!tool) {
						text = `Tool "${tc.name}" not found`;
						isError = true;
					} else {
						const out: any = await tool.execute(args);
						text = typeof out === "string" ? out : (out.text ?? "");
					}
				} catch (err: any) {
					text = `Error: ${err?.message ?? err}`;
					isError = true;
				}
				console.log(`\n[tool] ${tc.name} -> ${text.slice(0, 80).replace(/\n/g, "\\n")}`);
				return { tc, text, isError };
			});
			results.push(...(await Promise.all(ps)));
		}

		for (const r of results) {
			const toolMsg = {
				role: "tool",
				tool_call_id: r.tc.id,
				content: r.text.slice(0, 4000),
			};
			next.push(toolMsg);
			newEntries.push(toolMsg);
		}
	}

	return newEntries;
}

// ──────────────────── 入口 ────────────────────
async function main() {
	const cwd = process.cwd();
	const session = MiniSession.continueRecent(cwd);
	const tools = makeCodingTools(cwd) as RuntimeTool[];
	// ch5 工具没声明 executionMode，这里给 bash/edit/write 打上 sequential
	for (const t of tools) {
		if (t.name === "bash" || t.name === "edit" || t.name === "write") {
			(t as RuntimeTool).executionMode = "sequential";
		} else {
			(t as RuntimeTool).executionMode = "parallel";
		}
	}

	const prev = session.buildContext();
	console.log(`[session ${session.getFile() ?? "(in-memory)"} 已恢复 ${prev.length} 条消息]`);

	const rl = createInterface({ input: process.stdin, output: process.stdout });
	rl.setPrompt("> ");
	rl.prompt();

	rl.on("line", async (line) => {
		const userInput = line.trim();
		if (!userInput) {
			rl.prompt();
			return;
		}
		// 1) 用户消息进 session
		session.appendMessage({ role: "user", content: userInput });

		// 2) 拼当前 messages = system + 历史
		const messages = [{ role: "system", content: SYSTEM }, ...session.buildContext()];

		// 3) 跑一轮（可能多 turn）
		try {
			const newEntries = await runOneTurn(messages, tools);
			// 4) 新增的 entry 回写 session
			for (const e of newEntries) session.appendMessage(e);
		} catch (err: any) {
			console.error(`[error] ${err?.message ?? err}`);
		}
		rl.prompt();
	});

	rl.on("close", () => {
		console.log("\n[bye]");
		process.exit(0);
	});
}

main();
