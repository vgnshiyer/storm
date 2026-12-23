// The chats: what was asked about a storm, and what was answered. They are kept here, in the
// app's own data and apart from the storms' files, because nothing of them is kept by the
// model's side: every question goes out with its whole conversation (ai.js), and this is the
// only copy. Brought over from Inquisitive.
//
//   <userData>/chats.db   a database (SQLite) of two tables:
//
//     chats      one row for each conversation: the storm it is about (its id), what it is
//                called, the model that last answered, when it was begun and when it was last
//                added to; and, once it has grown long, a summary of its older part with the
//                last message that summary takes in
//     messages   one row for each question and each answer, in the order they came: whose it
//                is, its text, whether an answer is whole, was stopped, or failed partway, and
//                which storms were looked at to give it
//
// The file is made when the first question is asked, not before. A storm's chats go when the
// storm is deleted.

const { ipcMain } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { z } = require('zod');

const VERSION = 1; // of how the tables are laid out
const TITLE = 60; // a chat is called by its first question, cut to this many letters
const UNREADABLE = [11, 26]; // what SQLite says of a file that is damaged, or is no database

const LAYOUT = `
  CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    storm TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    made INTEGER NOT NULL,
    used INTEGER NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    summed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'whole',
    model TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL,
    looked TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS chats_of ON chats (storm, used);
  CREATE INDEX IF NOT EXISTS messages_of ON messages (chat, id);
`;

/** What main.js hands over: `file()`, where the database is; `model()`, the model in use, or
    null; and `converse(request, options)`, which sends a conversation to it (ai.js) and
    resolves with { text, model }. */
let given = null;

// ---------- the database ----------

let db = null;

/** The database, opened if it was not; with `make`, made if there is none yet. Without it,
    null where there is none: nothing is written just for looking. One that cannot be read is
    set aside, not written over, and a new one begun. One laid out by a later Storm is left
    alone. */
function store(make) {
  if (db) return db;
  const file = given.file();
  if (!make && !fs.existsSync(file)) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const first of [true, false]) {
    let opened = null;
    try {
      opened = new DatabaseSync(file);
      const version = opened.prepare('PRAGMA user_version').get().user_version;
      if (version > VERSION) throw new Error('these chats were kept by a later Storm');
      opened.exec('PRAGMA foreign_keys = ON');
      if (version < 1) opened.exec(`BEGIN; ${LAYOUT} PRAGMA user_version = ${VERSION}; COMMIT;`);
      return (db = opened);
    } catch (error) {
      try {
        opened?.close();
      } catch {
        // never opened
      }
      if (!first || !UNREADABLE.includes(error.errcode)) throw error;
      fs.renameSync(file, path.join(path.dirname(file), `chats.unreadable-${Date.now()}.db`));
      if (!make) return null;
    }
  }
}

// A row comes from the database as a bare object; this makes it an ordinary one, to send on.
const plain = (row) => (row ? { ...row } : null);

// ---------- what is kept ----------

/** The chats about a storm, the one last added to first. */
const list = (storm) => store(false)?.prepare('SELECT * FROM chats WHERE storm = ? ORDER BY used DESC, made DESC').all(String(storm)).map(plain) ?? [];
const chatOf = (id) => plain(store(false)?.prepare('SELECT * FROM chats WHERE id = ?').get(String(id)));
const messagesOf = (id) => store(false)?.prepare('SELECT id, role, text, state, model, at, looked FROM messages WHERE chat = ? ORDER BY id').all(String(id)).map((row) => ({ ...row, looked: JSON.parse(row.looked) })) ?? [];

/** A chat and everything said in it, oldest first: { chat, messages }; null if it is not kept. */
function read(id) {
  const chat = chatOf(id);
  return chat ? { chat, messages: messagesOf(chat.id) } : null;
}

/** Adds a message to a chat, and gives it back as kept. */
function add(chat, role, text, { state = 'whole', model = '', looked = [] } = {}) {
  const kept = store(true);
  const at = Date.now();
  const { lastInsertRowid } = kept.prepare('INSERT INTO messages (chat, role, text, state, model, at, looked) VALUES (?, ?, ?, ?, ?, ?, ?)').run(chat, role, text, state, model, at, JSON.stringify(looked));
  kept.prepare('UPDATE chats SET used = ? WHERE id = ?').run(at, chat);
  return { id: Number(lastInsertRowid), role, text, state, model, at, looked };
}

/** Calls a chat something else. */
function rename(id, title) {
  const named = String(title ?? '').trim();
  if (named) store(false)?.prepare('UPDATE chats SET title = ? WHERE id = ?').run(named, String(id));
}

/** Takes a chat away, and everything said in it. */
const remove = (id) => void store(false)?.prepare('DELETE FROM chats WHERE id = ?').run(String(id));

/** Takes away every chat about a storm: it has been deleted. */
const forget = (storm) => void store(false)?.prepare('DELETE FROM chats WHERE storm = ?').run(String(storm));

// ---------- what the model may look at ----------
// The open storm goes with every question. The writer's other storms the model asks for
// itself, when a question needs them, with these. The window answers (renderer/app.js), since
// it holds every storm as it stands, what was typed a moment ago included.

const LOOKS = [
  {
    name: 'search_storms',
    description: "Looks through the writer's other storms, their names and every tweet, for the words given, and gives each storm that has them in it: its id, its name, when it was last changed, and the tweets they are in. A tweet is found when it has all the words, in any order, so one telling word finds more than several do. With no words, it lists all the storms, the latest first.",
    input: { words: z.string().optional().describe('The words to look for. Leave out to list every storm.') },
  },
  {
    name: 'read_storm',
    description: "The whole of one of the writer's other storms, tweet by tweet. A very long one comes a part at a time: the reply says where the next part begins.",
    input: {
      id: z.string().min(1).describe('The id of the storm, as search_storms gives it.'),
      from: z.number().int().min(1).optional().describe('The number of the tweet to begin at: for a part after the first.'),
    },
  },
];
const LOOKING =
  "You can look through the writer's other storms with your tools: search them, or list them all, and read any of them whole. Look before you answer whenever the answer depends on what they have written before, and do not guess at it. Call a storm by its name, never by its id.";
const LOOK_WAIT = 30e3; // how long the window has to answer

/** What a tool takes, as JSON Schema. */
function schemaOf(input) {
  const { $schema, ...schema } = z.toJSONSchema(z.object(input));
  return schema;
}

const looks = new Map(); // what has been asked of the window and not yet answered, by its key

/** Asks the window a question came from to look something up in the storms: resolves with
    { text, label }: what it found, in words, and what it looked at, in a few words for the
    writer (none, if it looked at nothing). */
function lookAt(sender, id, name, input) {
  return new Promise((resolve) => {
    if (sender.isDestroyed()) return resolve({ text: 'The storms are no longer open.', label: '' });
    const key = crypto.randomUUID();
    const done = (text, label = '') => {
      clearTimeout(timer);
      looks.delete(key);
      resolve({ text, label });
    };
    const timer = setTimeout(() => done('The storms took too long to answer.'), LOOK_WAIT);
    looks.set(key, done);
    sender.send('chats:look', key, id, name, input ?? {});
  });
}

// ---------- what the model is told of its part ----------

const BRIEF = [
  'You are helping someone who is writing a storm: a thread for X, made of numbered tweets. You talk with them in a panel beside it, in a writing app called Storm.',
  'Answer plainly and briefly. Be direct and specific, say what works as well as what does not, and do not flatter.',
  'You cannot change the storm: they read what you say and edit it themselves. Never say that you have changed something, or will.',
  'When you offer wording for a tweet, put each one by itself in a block quote ("> "), with nothing else in the quote, so that they can copy it. Do not use block quotes for anything else.',
  'Write in Markdown, and lightly: a short list where it truly helps, and no headings. Call a tweet "tweet 6", not "[6]".',
].join(' ');

// ---------- long chats ----------
// A chat is sent whole with every question, so one that has grown long is cut down for the
// model: its older part is summarised once (by the model in use, after an answer, when the
// part not yet summarised passes COMPACT_AT), and from then on the summary goes in place of
// those messages. Nothing is taken from what is kept, or from what the writer sees. The
// latest of the conversation is left as it is, the cut falls where a question begins, and a
// summary already made is added to, not made again.

const COMPACT_AT = 120e3; // letters not yet summarised, at which the older part is (about 30,000 tokens)
const KEPT_WHOLE = 40e3; // letters of the latest conversation left as they are (about 10,000 tokens)
const SUMMARY = `The messages above are a conversation between a writer and you, about a storm (a thread for X) they are writing. Write the summary of it that you will be given later in place of these messages, so that the conversation can go on.

Use this format:

## What the writer is after
[What they want from the storm and from you, as far as it has shown.]

## What has been said
- [Each thing asked and what was answered, with the tweets or storms it rests on.]

## Still open
- [Questions left unanswered, or "(none)".]

## How they like to be answered
- [Anything they have asked for: length, manner, what to leave out. Or "(none)".]

Keep it short. Keep names, tweet numbers and quotations exact.`;
const SUMMARY_ON = `The messages above are NEW messages of the conversation, to be taken into the summary given in <previous-summary> tags. Keep what is there, add what is new, and leave out only what no longer matters. Use the same format, and keep names, tweet numbers and quotations exact.`;

const summing = new Set(); // the chats being summarised just now
const size = (messages) => messages.reduce((sum, one) => sum + one.text.length, 0);

/** Summarises the older part of a chat that has grown long (see above). It is done after an
    answer, out of the writer's way; if it cannot be done, it is tried again after the next. */
async function shorten(id) {
  const chat = chatOf(id);
  if (!chat || summing.has(chat.id)) return;
  const fresh = messagesOf(chat.id).filter((one) => one.id > chat.summed);
  if (size(fresh) < COMPACT_AT) return;
  // The cut: back from the end until enough is left whole, then on to where a question begins.
  let cut = fresh.length;
  for (let whole = 0; cut > 0 && whole < KEPT_WHOLE; cut--) whole += fresh[cut - 1].text.length;
  while (cut < fresh.length && fresh[cut].role !== 'user') cut++;
  const older = fresh.slice(0, cut);
  if (!older.length || cut === fresh.length) return;
  summing.add(chat.id);
  try {
    const spoken = older.map((one) => `${one.role === 'assistant' ? 'You' : 'The writer'}:\n${one.text}`).join('\n\n');
    const text = `${chat.summary ? `<previous-summary>\n${chat.summary}\n</previous-summary>\n\n` : ''}${spoken}\n\n${chat.summary ? SUMMARY_ON : SUMMARY}`;
    const made = await given.converse({ system: 'You keep the notes of a conversation, so that it can go on when its older messages are put away.', messages: [{ role: 'user', text }], tools: [] }, {});
    if (made.text.trim() && chatOf(chat.id)) store(false)?.prepare('UPDATE chats SET summary = ?, summed = ? WHERE id = ?').run(made.text.trim(), older.at(-1).id, chat.id);
  } catch {
    // not this time
  } finally {
    summing.delete(chat.id);
  }
}

/** What of a chat goes to the model: the messages its summary does not take in, and that
    summary as a line more to tell it. Should the summary not have been made (the model could
    not be asked, say) and the chat be very long, the oldest of it is left out. */
function spokenTo(chat) {
  let messages = messagesOf(chat.id).filter((one) => one.id > chat.summed);
  while (messages.length > 2 && size(messages) > 2 * COMPACT_AT) messages = messages.slice(1);
  while (messages.length > 1 && messages[0].role !== 'user') messages = messages.slice(1);
  return { messages: messages.map(({ role, text }) => ({ role, text })), summary: chat.summary ? `This conversation has gone on for a while. Its earlier part, in summary:\n${chat.summary}` : '' };
}

// ---------- asking ----------

const answering = new Map(); // the questions that are out, by the window's id for each: { chat, stop }

/** Asks a question in a chat, and keeps both it and what comes back. `chat` names the chat;
    without it a new one is begun, about `storm` (its id), and called by the question. `about`
    is the storm as it now stands, which the model is told, and `rules` the writer's own
    instructions.

    It tells of what happens as it does: first { chat, question }, once the question is kept;
    then { said } as the answer comes, its words whole so far each time; { looking: a tool's
    name } when the model goes to look at the other storms, after which the words begin
    again; and at the end one of { done, answer }, { stopped, answer } or { error, answer }.
    `answer` is the answer as kept. What had come of one that was stopped or failed is kept
    too, marked so; if nothing had, there is no answer (null), and the question stays.

    `look` is how the model's tools reach the storms: (name, input), giving { text, label }.
    What it looked at is kept with the answer (`looked`, a few words for each).

    With `again`, nothing new is asked: the chat's last question is asked once more, and the
    answer it had (if it had one) gives way to the new one. */
async function ask(id, { chat: into, storm, text, again, about, rules }, tell, look) {
  const asked = String(text ?? '').trim();
  if (!asked && !again) return void tell({ error: 'There is nothing to ask.' });
  let chat = null;
  let question = null;
  const stop = new AbortController();
  answering.set(id, { chat: into, stop }); // from here on it can be called off
  let words = ''; // what is being said now, whole so far
  const looked = [];
  let due = null;
  let end = null;
  try {
    // With no model to ask, nothing is kept: the question would only sit there unanswered.
    if (!(await given.model())) return void tell({ error: 'No AI is connected.' });
    try {
      const kept = store(true);
      chat = into ? chatOf(into) : null;
      if ((into || again) && !chat) return void tell({ error: 'That chat is no longer kept.' });
      if (chat && [...answering].some(([other, one]) => other !== id && one.chat === chat.id)) return void tell({ error: 'This chat is still being answered.' });
      kept.exec('BEGIN');
      try {
        if (again) {
          const said = messagesOf(chat.id);
          if (said.at(-1)?.role === 'assistant') kept.prepare('DELETE FROM messages WHERE id = ?').run(said.pop().id);
          question = said.at(-1);
          if (question?.role !== 'user') throw new Error('there is no question to ask again');
        } else {
          if (!chat) {
            const now = Date.now();
            const title = asked.replace(/\s+/g, ' ');
            chat = { id: crypto.randomUUID(), storm: String(storm), title: title.length > TITLE ? title.slice(0, TITLE - 1).trimEnd() + '…' : title, made: now, used: now, summary: '', summed: 0 };
            kept.prepare('INSERT INTO chats (id, storm, title, made, used) VALUES (?, ?, ?, ?, ?)').run(chat.id, chat.storm, chat.title, chat.made, chat.used);
          }
          question = add(chat.id, 'user', asked);
        }
        kept.exec('COMMIT');
      } catch (error) {
        kept.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      return void tell({ error: `The question could not be kept (${error.message}).` });
    }
    answering.get(id).chat = chat.id;
    tell({ chat, question });

    try {
      stop.signal.throwIfAborted();
      const { messages, summary } = spokenTo(chat);
      const system = [BRIEF, String(about ?? ''), summary, rules ? `The writer has added instructions of their own. Follow them, and do not repeat them back:\n${String(rules)}` : ''].filter(Boolean).join('\n\n');
      const tools = LOOKS.map((one) => ({
        ...one,
        schema: schemaOf(one.input),
        run: async (input) => {
          const { text: found, label } = await look(one.name, input);
          if (label && looked.at(-1) !== label) looked.push(label);
          return found;
        },
      }));
      // The words go to the window at most once a moment, whole so far each time.
      const onText = (now) => {
        words = now;
        due ??= setTimeout(() => ((due = null), tell({ said: words })), 40);
      };
      const onUse = (name) => {
        clearTimeout(due);
        due = null;
        words = ''; // what it had begun to say before it looked gives way to what it says after
        tell({ looking: name });
      };
      end = { done: true, ...(await given.converse({ system, note: LOOKING, messages, tools }, { signal: stop.signal, onText, onUse })) };
    } catch (error) {
      end = stop.signal.aborted ? { stopped: true, text: words } : { error: error.message, text: words };
    }
  } finally {
    clearTimeout(due);
    answering.delete(id);
  }

  let answer = null;
  try {
    // The chat may have been taken away while it was being answered: then there is nowhere to keep it.
    if (end.text?.trim() && chatOf(chat.id)) answer = add(chat.id, 'assistant', end.text.trim(), { state: end.done ? 'whole' : end.stopped ? 'stopped' : 'failed', model: end.model ?? '', looked });
    if (answer && end.model) store(false)?.prepare('UPDATE chats SET model = ? WHERE id = ?').run(end.model, chat.id);
  } catch (error) {
    return void tell({ error: `The answer could not be kept (${error.message}).`, answer: null });
  }
  if (end.done) shorten(chat.id); // a chat grown long is summarised for the next question, out of the way of this answer
  tell(end.done ? { done: true, answer } : end.stopped ? { stopped: true, answer } : { error: end.error, answer });
}

// ---------- what the window can ask for ----------

function listen(from) {
  given = from;
  ipcMain.handle('chats:list', (_e, storm) => list(storm));
  ipcMain.handle('chats:read', (_e, id) => read(id));
  ipcMain.handle('chats:rename', (_e, id, title) => rename(id, title));
  ipcMain.handle('chats:remove', (_e, id) => remove(id));
  ipcMain.handle('chats:forget', (_e, storm) => forget(storm));
  ipcMain.on('chats:ask', (e, id, request) => {
    const tell = (part) => !e.sender.isDestroyed() && e.sender.send('chats:part', id, part);
    ask(String(id), request ?? {}, tell, (name, input) => lookAt(e.sender, id, name, input)).catch((error) => tell({ error: error.message, answer: null }));
  });
  ipcMain.on('chats:looked', (_e, key, text, label) => looks.get(String(key))?.(String(text ?? ''), String(label ?? '')));
  ipcMain.on('chats:stop', (_e, id) => answering.get(String(id))?.stop.abort());
}

module.exports = { listen };
