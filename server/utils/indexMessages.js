// Turns stored (redacted) messages into searchable chunks for "Ask your inbox".
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import Chunk from "../models/chunk.model.js";
import Message from "../models/message.model.js";
import { EMBEDDING_MODEL, getEmbeddings } from "./embeddings.js";
import { stopRequested } from "./stopSync.js";
import { senderAddress } from "./today.js";

// Emails indexed at once. Each piece of text gets a vector of 1,024 numbers,
// so a whole inbox in one go does not fit in the server's memory.
const BATCH_SIZE = 20;

const splitter = new RecursiveCharacterTextSplitter({ chunkSize: 800, chunkOverlap: 100 });

const senderName = (from = "") => from.replace(/<[^>]*>/, "").replace(/"/g, "").trim() || from;

// The header goes on every chunk, so a chunk found on its own still says who
// sent it, about what, and when.
export function headerOf(message) {
  // The day in India, not UTC: an email at 11 pm is still that day.
  const date = message.date.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return `From: ${message.fromMe ? "me" : senderName(message.from)} | Subject: ${message.subject} | Date: ${date}`;
}

export async function chunksOf(message) {
  const header = headerOf(message);
  const parts = message.body.trim() ? await splitter.splitText(message.body) : [""];
  return parts.map((part) => `${header}\n${part}`.trim());
}

// Indexes the given messages, replacing any chunks they already have (used
// again when a message is re-stored strictly). Every batch is saved before the
// next one starts, so a failure or restart does not lose the ones before it.
export async function indexMessages(userId, gmailIds) {
  let count = 0;
  for (let i = 0; i < gmailIds.length; i += BATCH_SIZE) {
    if (stopRequested(userId)) break;
    count += await indexBatch(userId, gmailIds.slice(i, i + BATCH_SIZE));
  }
  return count;
}

async function indexBatch(userId, gmailIds) {
  const messages = await Message.find({ userId, gmailId: { $in: gmailIds } });

  const rows = [];
  for (const message of messages) {
    const sender = message.fromMe ? "me" : senderAddress(message.from);
    (await chunksOf(message)).forEach((text, part) => {
      rows.push({ userId, gmailId: message.gmailId, threadId: message.threadId, date: message.date, sender, part, text });
    });
  }
  if (rows.length === 0) return 0;

  const vectors = await getEmbeddings().embedDocuments(rows.map((row) => row.text));
  // "Delete all my data" may have come in while waiting for the vectors.
  if (stopRequested(userId)) return 0;
  await Chunk.deleteMany({ userId, gmailId: { $in: gmailIds } });
  await Chunk.insertMany(rows.map((row, i) => ({ ...row, embedding: vectors[i], embeddingModel: EMBEDDING_MODEL })));
  return rows.length;
}

// Messages that have no chunks yet: the first run after RAG was added, or
// after a failed embedding call.
export async function indexMissing(userId) {
  const indexed = new Set(await Chunk.distinct("gmailId", { userId }));
  const all = await Message.distinct("gmailId", { userId });
  return indexMessages(
    userId,
    all.filter((id) => !indexed.has(id)),
  );
}
