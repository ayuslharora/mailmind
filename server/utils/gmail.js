// Only the Gmail part: the full "googleapis" package loads every Google service
// and takes about 100 MB of memory.
import google from "@googleapis/gmail";
import { convert } from "html-to-text";

export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];

export const createOAuthClient = () =>
  new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI,
  );

// Line endings are normalised to \n: a stray \r breaks multiline regexes and
// makes terminals overwrite text.
const decode = (data) => Buffer.from(data, "base64url").toString("utf8").replace(/\r\n?/g, "\n");

const header = (payload, name) =>
  payload.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

function findPart(part, mimeType) {
  if (part.mimeType === mimeType && part.body?.data) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return null;
}

// Some senders put only a stub such as "Email Template" in the plain-text
// part, so a short plain-text part loses to the HTML part.
const MIN_PLAIN_TEXT = 200;

// Removes HTML comments such as <!--[if !mso]><!--> that some senders leave
// in the plain-text part.
const stripComments = (text) => text.replace(/<!--[\s\S]*?-->/g, "");

// Prefers the plain-text part; falls back to the HTML part converted to text.
// Links stay in the text as "label [url]" so redaction can see them.
function bodyText(payload) {
  const plain = findPart(payload, "text/plain");
  const html = findPart(payload, "text/html");
  const plainText = plain ? stripComments(decode(plain.body.data)) : "";
  if (plainText.trim().length >= MIN_PLAIN_TEXT || !html) return plainText;
  return convert(decode(html.body.data), {
    wordwrap: false,
    selectors: [
      { selector: "a", options: { hideLinkHrefIfSameAsText: true } },
      { selector: "img", format: "skip" },
    ],
  });
}

export async function getProfile(auth) {
  const gmail = google.gmail({ version: "v1", auth });
  const { data } = await gmail.users.getProfile({ userId: "me" });
  return { email: data.emailAddress, messagesTotal: data.messagesTotal, historyId: data.historyId };
}

// One page of message IDs, newest first.
export async function listMessagePage(auth, { query, pageToken, pageSize = 100 }) {
  const gmail = google.gmail({ version: "v1", auth });
  const { data } = await gmail.users.messages.list({ userId: "me", q: query, maxResults: pageSize, pageToken });
  return { ids: (data.messages ?? []).map((m) => m.id), nextPageToken: data.nextPageToken };
}

export async function listMessageIds(auth, { query, max }) {
  const ids = [];
  let pageToken;
  do {
    const page = await listMessagePage(auth, { query, pageToken, pageSize: Math.min(500, max - ids.length) });
    ids.push(...page.ids);
    pageToken = page.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids;
}

export async function getMessage(auth, id) {
  const gmail = google.gmail({ version: "v1", auth });
  const { data } = await gmail.users.messages.get({ userId: "me", id, format: "full" });
  return {
    id: data.id,
    threadId: data.threadId,
    labelIds: data.labelIds ?? [],
    from: header(data.payload, "From"),
    date: new Date(Number(data.internalDate)),
    subject: header(data.payload, "Subject"),
    body: bodyText(data.payload),
    // Sent by a mailing tool: one of the signals the promotion rules use.
    bulkSender:
      Boolean(header(data.payload, "List-Unsubscribe")) || /bulk|list/i.test(header(data.payload, "Precedence")),
  };
}

// Mail in spam or trash is treated as gone.
const HIDDEN_LABELS = ["SPAM", "TRASH"];
const isHidden = (labelIds = []) => labelIds.some((label) => HIDDEN_LABELS.includes(label));

// What changed since Gmail's history bookmark: for every message touched, its
// thread and whether it should now be stored (present) or removed. Events are
// applied in order, so a message added and then trashed ends up removed.
// Gmail answers 404 when the bookmark is too old (about a week).
export async function listChanges(auth, startHistoryId) {
  const gmail = google.gmail({ version: "v1", auth });
  const changes = new Map();
  const set = (message, present) => changes.set(message.id, { threadId: message.threadId, present });

  let pageToken;
  let historyId = startHistoryId;
  do {
    const { data } = await gmail.users.history.list({
      userId: "me",
      startHistoryId,
      pageToken,
      historyTypes: ["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"],
    });
    for (const entry of data.history ?? []) {
      for (const { message } of entry.messagesAdded ?? []) set(message, !isHidden(message.labelIds));
      for (const { message } of entry.messagesDeleted ?? []) set(message, false);
      for (const { message, labelIds } of entry.labelsAdded ?? []) if (isHidden(labelIds)) set(message, false);
      for (const { message, labelIds } of entry.labelsRemoved ?? []) {
        if (isHidden(labelIds)) set(message, !isHidden(message.labelIds));
      }
    }
    historyId = data.historyId ?? historyId;
    pageToken = data.nextPageToken;
  } while (pageToken);

  return { changes, historyId };
}
