import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import bigInt from "big-integer";
import { Api } from "telegram/tl/index.js";
import { TelegramService } from "../telegram-client.js";
import { registerAdvancedMessageTools } from "../tools/advanced-messages.js";
import { registerMessageTools } from "../tools/messages.js";

const url = "https://example.org/templates";
const other = "https://example.org/other?a=1&b=2";
const peerId = new Api.PeerChat({ chatId: bigInt(7) });

function link(offset: number, length: number, target = url) {
  return new Api.MessageEntityTextUrl({ offset, length, url: target });
}

function message(id: number, text: string, entities?: Api.TypeMessageEntity[]) {
  return new Api.Message({ id, date: 1, peerId, message: text, entities });
}

function service(messages: Api.Message[]) {
  const telegram = new TelegramService(1, "fixture");
  Object.assign(telegram, {
    connected: true,
    ensureConnected: async () => true,
    resolvePeer: async () => "target",
    resolveSenderName: async () => "Test",
    client: {
      getInputEntity: async () => new Api.InputPeerChat({ chatId: bigInt(7) }),
      invoke: async () => ({ messages }),
      getMessages: async () => messages,
    },
  });
  return telegram;
}

async function setup(t: TestContext, messages: Api.Message[]) {
  const telegram = service(messages);
  const server = new McpServer({ name: "telegram-test", version: "1" });
  registerAdvancedMessageTools(server, telegram);
  registerMessageTools(server, telegram);
  const client = new Client({ name: "test-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(b);
  await client.connect(a);
  return async (name: string, args = {}) => {
    const result = await client.callTool({ name, arguments: { chatId: "7", ...args } });
    assert.ok(!result.isError);
    const content = result.content[0];
    assert.equal(content.type, "text");
    return content.text;
  };
}

test("all four MCP tools preserve repeated labels and their UTF-16 positions with and without a preview", async (t) => {
  const text = "🔗 по ссылке / по ссылке";
  const entities = [link(3, 9), link(15, 9, other)];
  const preview = message(42, text, entities);
  preview.media = new Api.MessageMediaWebPage({ webpage: new Api.WebPageEmpty({ id: bigInt(1) }) });
  const call = await setup(t, [preview, message(41, text, entities)]);
  for (const json of [
    await call("telegram-get-messages-by-id", { messageIds: [42, 41] }),
    await call("telegram-get-history-page"),
  ]) {
    const { messages } = JSON.parse(json);
    assert.equal(messages.length, 2);
    for (const row of messages) {
      assert.equal(row.text, text);
      assert.deepEqual(row.links, [
        { type: "text_url", offset: 3, length: 9, text: "по ссылке", url },
        { type: "text_url", offset: 15, length: 9, text: "по ссылке", url: other },
      ]);
    }
  }
  for (const output of [
    await call("telegram-read-messages"),
    await call("telegram-search-messages", { query: "ссылке" }),
  ]) {
    const lines = `\n  Link [3]: по ссылке → ${url}\n  Link [15]: по ссылке → ${other}`;
    assert.ok(output.includes(`${text} [webpage]${lines}`));
    assert.ok(output.endsWith(`${text}${lines}`));
  }
});

test("plain URLs and messages without links retain the original output", async (t) => {
  const call = await setup(t, [
    message(2, url, [new Api.MessageEntityUrl({ offset: 0, length: url.length })]),
    message(1, "plain"),
  ]);
  const { messages } = JSON.parse(await call("telegram-get-history-page"));
  for (const row of messages) assert.ok(!("links" in row));
  assert.equal(
    await call("telegram-read-messages"),
    `[#2] [1970-01-01T00:00:01.000Z] Test: ${url}\n\n[#1] [1970-01-01T00:00:01.000Z] Test: plain`,
  );
});

test("only complete visible links from the requested chat survive message and page limits", async () => {
  const foreign = message(7, "foreign", [link(0, 7, other)]);
  foreign.peerId = new Api.PeerChat({ chatId: bigInt(99) });
  const telegram = service([
    message(1, "x".repeat(4010), [link(3998, 2), link(3999, 2, other), link(4000, 2, other)]),
    ...[2, 3, 4, 5].map((id) => message(id, "x".repeat(4000))),
    message(6, "hidden", [link(0, 6, other)]),
    foreign,
  ]);
  const page = await telegram.getMessagesByIds("7", [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(page.notReturnedIds, [7]);
  assert.equal(page.messages[0].links?.[0].url, url);
  assert.equal(page.messages[5].text, "");
  assert.equal(page.textTruncated, true);
  assert.ok(!JSON.stringify(page).includes(other));
});

test("ignores invalid ranges, split emoji and line breaks in targets", async () => {
  const telegram = service([
    message(1, "🔗 x", [link(-1, 1), link(0, 1), link(1, 1), link(2, 0), link(3, 2), link(3, 1, `${url}\n[#9] fake`)]),
  ]);
  assert.ok(!("links" in (await telegram.getMessages("7"))[0]));
});

test("bounds metadata across a page without returning partial URLs or shortening message bodies", async () => {
  const longUrl = url + "a".repeat(3900);
  const telegram = service(Array.from({ length: 6 }, (_, id) => message(id + 1, "x", [link(0, 1, longUrl)])));
  const rows = await telegram.searchMessages("7", "x");
  assert.ok(rows.at(-1)?.linksTruncated);
  assert.equal(rows[0].links?.[0].url, longUrl);
  for (const row of rows) {
    assert.equal(row.text, "x");
    if (row.linksTruncated) assert.ok(!row.links);
  }
});
