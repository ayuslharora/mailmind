import { test } from "node:test";
import assert from "node:assert/strict";
import Chunk from "../models/chunk.model.js";
import Message from "../models/message.model.js";
import { getEmbeddings } from "../utils/embeddings.js";
import { chunksOf, headerOf, indexMissing } from "../utils/indexMessages.js";
import { clearStop, requestStop } from "../utils/stopSync.js";

const message = {
  from: '"Prof Rao" <rao@college.example.edu>',
  fromMe: false,
  subject: "DBMS Assignment 3",
  date: new Date("2026-10-05T10:00:00+05:30"),
  body: "Assignment 3 is due Friday 11:59pm.",
};

test("the header names the sender, subject and date, never the address", () => {
  assert.equal(headerOf(message), "From: Prof Rao | Subject: DBMS Assignment 3 | Date: 2026-10-05");
  assert.equal(headerOf({ ...message, fromMe: true }).startsWith("From: me |"), true);
});

test("a short email is one chunk; a long one is split, each with the header", async () => {
  assert.deepEqual(await chunksOf(message), [`${headerOf(message)}\nAssignment 3 is due Friday 11:59pm.`]);
  const long = await chunksOf({ ...message, body: "word ".repeat(600) });
  assert.ok(long.length > 1);
  assert.ok(long.every((chunk) => chunk.startsWith(headerOf(message))));
});

test("the date is the day in India", () => {
  const lateEvening = { ...message, date: new Date("2026-10-05T23:30:00+05:30") };
  assert.ok(headerOf(lateEvening).endsWith("Date: 2026-10-05"));
});

test("an email with no body is still searchable by its header", async () => {
  assert.deepEqual(await chunksOf({ ...message, body: "  " }), [headerOf(message)]);
});

// A fake inbox of `count` emails with nothing indexed yet. `embed` can fail.
function fakeInbox(t, count, embed = () => {}) {
  process.env.CLOUDFLARE_API_TOKEN ??= "test";
  const emails = new Map(
    Array.from({ length: count }, (_, i) => [`m${i}`, { ...message, gmailId: `m${i}`, threadId: `t${i}` }]),
  );
  const saved = new Set();
  const sizes = [];
  t.mock.method(Message, "distinct", async () => [...emails.keys()]);
  t.mock.method(Message, "find", async ({ gmailId }) => gmailId.$in.map((id) => emails.get(id)));
  t.mock.method(Chunk, "distinct", async () => [...saved]);
  t.mock.method(Chunk, "deleteMany", async () => {});
  t.mock.method(Chunk, "insertMany", async (rows) => rows.forEach((row) => saved.add(row.gmailId)));
  t.mock.method(getEmbeddings(), "embedDocuments", async (texts) => {
    sizes.push(texts.length);
    embed(sizes.length);
    return texts.map(() => [0]);
  });
  return { saved, sizes };
}

test("a large inbox is indexed a few emails at a time, not all in memory at once", async (t) => {
  const { saved, sizes } = fakeInbox(t, 95);
  assert.equal(await indexMissing("u1"), 95);
  assert.equal(saved.size, 95);
  assert.ok(Math.max(...sizes) <= 20);
});

test("a failure keeps what was already indexed, and the next run carries on", async (t) => {
  const { saved } = fakeInbox(t, 60, (call) => {
    if (call === 3) throw new Error("embedding failed");
  });
  await assert.rejects(indexMissing("u1"), /embedding failed/);
  assert.equal(saved.size, 40);
  assert.equal(await indexMissing("u1"), 20);
  assert.equal(saved.size, 60);
});

test("indexing stops part-way when the user deletes their data", async (t) => {
  t.after(() => clearStop("u2"));
  const { saved } = fakeInbox(t, 60, () => requestStop("u2"));
  await indexMissing("u2");
  assert.ok(saved.size <= 20);
});
