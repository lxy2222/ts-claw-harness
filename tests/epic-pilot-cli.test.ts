import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../examples/slack-jira-pilot/cli.ts", import.meta.url));
const sampleInputPath = fileURLToPath(new URL("../examples/slack-jira-pilot/sample-input.json", import.meta.url));
const sampleDraft = JSON.parse(readFileSync(new URL("../examples/slack-jira-pilot/sample-draft.json", import.meta.url), "utf8")) as unknown;

interface SentMessage {
  role: string;
  content?: string;
  tool_call_id?: string;
}

test("脚本化 provider 验证 CLI 草稿执行链路，不验证真实模型归并质量", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "tiny-claw-epic-cli-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const workDir = path.join(temp, "pilot");
  let requests = 0;
  let sourceFiles: { path: string; sourceId: string }[] = [];
  const handlerErrors: unknown[] = [];
  const toolResult = (messages: SentMessage[], id: string): string => {
    const result = messages.find((message) => message.role === "tool" && message.tool_call_id === id);
    assert.ok(result?.content, `应收到工具 ${id} 的实际执行结果`);
    return result.content;
  };
  const call = (id: string, name: string, args: unknown) => ({
    id, type: "function", function: { name, arguments: JSON.stringify(args) },
  });
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, "Bearer local-test");
      const buffers: Buffer[] = [];
      for await (const chunk of request) buffers.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(buffers).toString("utf8")) as {
        model: string; stream?: boolean; messages: SentMessage[];
      };
      assert.equal(body.model, "local-test");
      assert.notEqual(body.stream, true);
      requests++;
      let tools: ReturnType<typeof call>[] = [];
      if (requests === 1) {
        tools = [call("task", "read_file", { path: "TASK.md" })];
      } else if (requests === 2) {
        assert.match(toolResult(body.messages, "task"), /draft\.json/);
        tools = [call("manifest", "read_file", { path: "manifest.json" })];
      } else if (requests === 3) {
        const manifest = JSON.parse(toolResult(body.messages, "manifest")) as {
          epic: { key: string }; sources: { id: string; files: string[] }[];
        };
        assert.equal(manifest.epic.key, "DEMO-42");
        sourceFiles = manifest.sources.flatMap((source) => source.files.map((file) => ({ path: file, sourceId: source.id })));
        assert.ok(sourceFiles.length >= 3);
        tools = sourceFiles.map((file, index) => call(`source-${index}`, "read_file", { path: file.path }));
      } else if (requests === 4) {
        sourceFiles.forEach((file, index) => {
          assert.ok(toolResult(body.messages, `source-${index}`).includes(file.sourceId));
        });
        tools = [call("draft", "write_file", { path: "draft.json", content: JSON.stringify(sampleDraft, null, 2) })];
      } else {
        assert.equal(requests, 5);
        assert.ok(toolResult(body.messages, "draft"));
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: `scripted-${requests}`, object: "chat.completion", created: 0, model: "local-test",
        choices: [{ index: 0, finish_reason: tools.length ? "tool_calls" : "stop", message: {
          role: "assistant", content: tools.length ? null : "脚本化本地试验已完成。",
          ...(tools.length ? { tool_calls: tools } : {}),
        } }],
      }));
    } catch (error) {
      handlerErrors.push(error);
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "脚本化测试请求不符合预期" } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = {
    ...process.env,
    LLM_API_KEY: "local-test",
    LLM_MODEL: "local-test",
    LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
  };
  const nodeArgs = ["--import", import.meta.resolve("tsx/esm"), cli];
  const options = { cwd: temp, env, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 };
  const prepared = await exec(process.execPath, [...nodeArgs, "prepare", "--input", sampleInputPath, "--workdir", workDir], options);
  assert.equal(JSON.parse(prepared.stdout).code, 0);
  assert.equal(requests, 0);
  const result = await exec(process.execPath, [...nodeArgs, "run", "--workdir", workDir], options);
  assert.equal(handlerErrors.length, 0);
  assert.equal(requests, 5);
  const report = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { code: number; output: string };
  assert.equal(report.code, 0);
  assert.equal(report.output, path.join(realpathSync(workDir), "epic-update.md"));
  assert.deepEqual(JSON.parse(readFileSync(path.join(workDir, "draft.json"), "utf8")), sampleDraft);
  const markdown = readFileSync(report.output, "utf8");
  const input = JSON.parse(readFileSync(sampleInputPath, "utf8")) as { threads: { url: string }[] };
  input.threads.forEach((thread) => assert.ok(markdown.includes(thread.url)));
  const beforeRepeat = requests;
  await assert.rejects(exec(process.execPath, [...nodeArgs, "run", "--workdir", workDir], options), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match((error as Error & { stderr?: string }).stderr ?? "", /已有 draft\.json/);
    return true;
  });
  assert.equal(requests, beforeRepeat);
});
