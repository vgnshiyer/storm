// How Storm reaches an AI model. Two ways in:
// - a command-line tool already on this Mac, signed in to the user's own subscription. Storm
//   holds no account or password for these; it runs the tool, hands it the words, and reads
//   the reply.
// - an endpoint: an address that answers as a model API, with the user's own API key if it
//   wants one. A model running on this Mac (Ollama, LM Studio) is reached the same way.
// Each is asked two kinds of thing: one question about a tweet (`ask`, `askEndpoint`), or the
// next turn of a conversation, in which the model may look things up in the user's storms
// (`chat`, `chatEndpoint`).

const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const Anthropic = require('@anthropic-ai/sdk');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');
const pi = require('./pi');
const VERSION = require('./package.json').version;

/** Each way in: the subscription, the tool that carries it, and how that tool is asked. */
const PROVIDERS = [
  {
    id: 'claude',
    name: 'Claude',
    tool: 'Claude Code',
    bin: 'claude',
    login: ['auth', 'login'],
    page: 'https://claude.com/claude-code',
    async signedIn(file) {
      const { code, out } = await run(file, ['auth', 'status', '--json']);
      try {
        return JSON.parse(out).loggedIn === true;
      } catch {
        return code === 0;
      }
    },
    /** Claude Code has no command that lists its models, but it keeps the catalogue behind
        its own model menu on disk: each model's id and name, which are current, and which
        model each short name (opus, sonnet…) stands for. Without that file, the short names
        themselves are offered: each means the latest model of its line. */
    usual: 'opus',
    async models() {
      try {
        const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'cache', 'model-catalog');
        const newest = fs
          .readdirSync(dir)
          .filter((f) => /^published-[0-9a-f]+\.json$/.test(f))
          .map((f) => path.join(dir, f))
          .sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs)[0];
        const config = [JSON.parse(fs.readFileSync(newest, 'utf8')).document.surfaces.cc.model_selector_config].flat()[0];
        // The current models only, as Claude Code's own menu shows them; older ones sit in its overflow.
        const named = config.models.filter((m) => m.id && m.name);
        const current = named.filter((m) => m.section === 'main');
        const listed = (current.length ? current : named).map((m) => ({ id: String(m.id), name: `Claude ${m.name}`, levels: m.thinking?.type === 'effort' ? (m.thinking.effort_options || []).map((o) => String(o.id)) : [] }));
        if (listed.length) return { list: listed, usual: config.provider_alias_targets?.opus?.default };
      } catch {
        // No catalogue to read: fall back to the short names.
      }
      const levels = ['low', 'medium', 'high']; // the latest of each line takes a reasoning level
      return [
        { id: 'fable', name: 'Claude Fable', levels },
        { id: 'opus', name: 'Claude Opus', levels },
        { id: 'sonnet', name: 'Claude Sonnet', levels },
        { id: 'haiku', name: 'Claude Haiku', levels },
      ];
    },
    /** One prompt in, one reply out: no tools, none of the user's own Claude Code setup, nothing
        kept. It prints its work as a line of JSON per event: the reply's words as they come
        (handed to `onText`, whole so far each time), and a last line with the result. With no
        tools there is only the one message, so its end is the reply: the tool is stopped
        there rather than waited for, as it goes on for a few seconds with work of its own. */
    async ask(file, { system, prompt, model, effort }, { onText, ...options }) {
      const args = ['-p', '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--tools', '', '--safe-mode', '--no-session-persistence', '--system-prompt', system];
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      let said = '';
      let ended = false;
      const onLine = (line) => {
        if (!line.startsWith('{')) return;
        try {
          const event = JSON.parse(line).event;
          if (event?.delta?.type === 'text_delta' && event.delta.text) onText?.((said += event.delta.text));
          if (event?.type === 'message_stop' && said.trim()) ended = true;
        } catch {
          // not an event: nothing to show
        }
      };
      const done = await run(file, args, { ...options, input: prompt, cwd: workDir(), onLine, until: () => ended });
      if (ended) return said.trim();
      const result = lastJson(done.out, (line) => line.type === 'result') || lastJson(done.out);
      if (typeof result?.result === 'string' && result.result.trim() && !result.is_error) return result.result.trim();
      throw new Error(reason(result?.result || done.err || done.out, done, this.tool));
    },
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    tool: 'Codex',
    bin: 'codex',
    login: ['login'],
    page: 'https://github.com/openai/codex',
    async signedIn(file) {
      return (await run(file, ['login', 'status'])).code === 0;
    },
    /** Codex keeps a catalogue of the models the account can use, in the order it offers them,
        each with the reasoning levels it takes. */
    async models(file) {
      const { out } = await run(file, ['debug', 'models']);
      const listed = JSON.parse(out).models.filter((m) => m.visibility === 'list' && m.slug);
      return listed.sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)).map((m) => ({
        id: String(m.slug),
        name: String(m.display_name || m.slug),
        levels: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []).map((l) => (typeof l === 'string' ? l : l?.effort)).filter((l) => typeof l === 'string'),
      }));
    },
    /** Codex may read but not change anything, in a folder with nothing in it, and nothing of
        the exchange is kept. It is asked through its app server, which has a place of its own
        for instructions and sends the reply's words as they come. A Codex that has no such
        server, or speaks to it differently, is run the plain way instead, and hands over its
        reply whole. */
    async ask(file, request, options) {
      try {
        return await codexTurn(file, request, options);
      } catch (e) {
        if (options.signal?.aborted || e.final) throw e; // called off, or Codex's own last word
        return this.askWhole(file, request, options);
      }
    },
    /** The plain way: one run of `codex exec`, which writes its reply to a file. It has no
        separate place for instructions, so they lead the prompt. */
    async askWhole(file, { system, prompt, model, effort }, { onText, ...options }) {
      const cwd = workDir();
      const reply = path.join(cwd, `reply-${process.pid}-${Date.now()}-${++replies}.txt`);
      const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--ignore-rules', '--color', 'never', ...codexQuiet(), '-C', cwd, '-o', reply];
      if (model) args.push('-m', model);
      if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
      args.push('-');
      try {
        const done = await run(file, args, { ...options, input: `${system}\n\n${prompt}` });
        const text = done.code === 0 && fs.existsSync(reply) ? fs.readFileSync(reply, 'utf8').trim() : '';
        if (text) return text;
        throw new Error(reason(done.err || done.out, done, this.tool));
      } finally {
        fs.rmSync(reply, { force: true });
      }
    },
  },
  {
    id: 'grok',
    name: 'Grok',
    tool: 'Grok Build',
    bin: 'grok',
    login: ['login'],
    page: 'https://docs.x.ai/build/overview',
    /** Grok Build has no command that says only this, but its list of models opens with it. */
    async signedIn(file) {
      const { code, out } = await run(file, ['models'], { cwd: workDir(), env: grokEnv() });
      return code === 0 && !/not authenticated/i.test(out);
    },
    models: (file) => grokModels(file),
    ask: (file, request, options) => grokTurn(file, request, options),
  },
];
let replies = 0;

const byId = (id) => PROVIDERS.find((p) => p.id === id) || null;

// ---------- Codex's app server ----------

/** The user's own Codex setup names servers of tools (MCP) that Codex would start for every
    conversation, and apps it is connected to. A question about a storm needs none of them,
    and waits for each: these arguments switch them off for this run.

    Codex also has ways of its own to look round this Mac: its "read only" lets it run
    commands and open any picture, or send a helper to. None of that is Storm's to allow for a
    question about a tweet, nor is searching the web, so they are off too, and what it is handed
    is all it has. Each is set as a line of Codex's config rather than with --disable, which
    stops a Codex that has not heard of one of them; a line it does not know, it passes over. */
const CODEX_OFF = ['apps', 'plugins', 'shell_tool', 'unified_exec', 'view_image', 'image_generation', 'multi_agent', 'multi_agent_v2'];
function codexQuiet() {
  let names = [];
  try {
    const config = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'config.toml'), 'utf8');
    names = [...config.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+|"[^"\n]+")\]\s*$/gm)].map((m) => m[1]);
  } catch {
    // no setup of its own: nothing to switch off
  }
  const off = [...names.map((name) => `mcp_servers.${name}.enabled=false`), ...CODEX_OFF.map((name) => `features.${name}=false`), 'agents.enabled=false', 'web_search="disabled"'];
  return off.flatMap((line) => ['-c', line]);
}

/** One question to Codex through `codex app-server`: a program that takes requests and sends
    events, a line of JSON each, on its input and output. Storm starts it, opens a conversation
    that is not kept (the instructions go in as the conversation's own, the question as its one
    message), and stops it and everything it started when the reply is whole. `onText` is
    handed the reply's words as they come. An error marked `final` is Codex's answer to the
    question (it failed, or took too long); any other means the server could not be spoken to.

    `tools` are Storm's own that the model may use on its way to the reply, each { name,
    description, schema, run }: Codex asks for one here, and is sent what it found. `onUse` is
    told which. The words then begin again, and the reply is what is said last. */
function codexTurn(file, { system, prompt, model, effort, tools = [] }, { onText, onUse, signal, timeout = 120e3 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const cwd = workDir();
    const env = { ...process.env, PATH: [path.dirname(file), ...BIN_DIRS, process.env.PATH].filter(Boolean).join(path.delimiter) };
    const child = spawn(file, ['app-server', ...codexQuiet()], { cwd, env });
    const final = (message) => Object.assign(new Error(message), { final: true });
    let settled = false;
    const finish = (error, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', calledOff);
      stopTree(child);
      if (error) reject(error);
      else resolve(text);
    };
    const calledOff = () => finish(signal.reason);
    signal?.addEventListener('abort', calledOff, { once: true });
    const timer = setTimeout(() => finish(final('Codex took too long to reply.')), timeout);

    // Requests are numbered; the answer to each comes back under its number.
    const waiting = new Map();
    let asked = 0;
    const write = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    const request = (method, params) =>
      new Promise((ok, no) => {
        waiting.set(++asked, { ok, no });
        write({ id: asked, method, params });
      });

    let said = ''; // the message being written
    let answer = ''; // the last message written in full
    let used = 0;
    /** Codex asking for one of Storm's tools: it is run here, and what it found sent back. */
    const use = async ({ tool, arguments: input }) => {
      const one = tools.find((t) => t.name === tool);
      if (!one) return 'There is no such tool.';
      if (++used > pi.USES) return 'Enough has been looked up for one answer. Answer now, from what you have.';
      onUse?.(one.name);
      try {
        return String(await one.run(input ?? {}));
      } catch (e) {
        return `That could not be looked up (${e.message}).`;
      }
    };
    const heard = (m) => {
      if (m.method === undefined) {
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) w?.no(new Error(String(m.error.message || 'Codex refused the request.')));
        else w?.ok(m.result);
        return;
      }
      if (m.id !== undefined && m.method === 'item/tool/call') {
        use(m.params ?? {}).then((text) => !settled && write({ id: m.id, result: { success: true, contentItems: [{ type: 'inputText', text }] } }));
        return;
      }
      // Codex asking leave to do something (run a command, change a file): not here.
      if (m.id !== undefined) return write({ id: m.id, error: { code: -32601, message: 'Not available here.' } });
      const p = m.params || {};
      if (m.method === 'item/started' && p.item?.type === 'agentMessage') said = '';
      else if (m.method === 'item/agentMessage/delta') {
        said += String(p.delta || '');
        if (said.trim()) onText?.(said);
      } else if (m.method === 'item/completed' && p.item?.type === 'agentMessage') answer = String(p.item.text || '');
      else if (m.method === 'turn/completed') {
        if (p.turn?.status === 'completed' && answer.trim()) finish(null, answer.trim());
        else finish(final(String(p.turn?.error?.message || 'Codex stopped without a reply.').slice(0, 400)));
      }
    };

    let rest = '';
    let err = '';
    child.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.trim().startsWith('{')) continue;
        try {
          heard(JSON.parse(line));
        } catch {
          // not a message: nothing to act on
        }
      }
    });
    child.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    child.stdin.on('error', () => {}); // it may be gone before it has read a word
    child.on('error', (e) => finish(e));
    child.on('close', () => finish(new Error(reason(err, {}, 'Codex'))));

    (async () => {
      await request('initialize', { clientInfo: { name: 'storm', title: 'Storm', version: VERSION }, ...(tools.length && { capabilities: { experimentalApi: true } }) });
      write({ method: 'initialized' });
      const started = await request('thread/start', { cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true, ...(system && { developerInstructions: system }), ...(model && { model }), ...(tools.length && { dynamicTools: tools.map(({ name, description, schema }) => ({ type: 'function', name, description, inputSchema: schema })) }) });
      await request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: prompt }], ...(effort && { effort }) });
    })().catch((e) => finish(e));
  });
}

// ---------- Grok Build ----------
// Grok Build is made for working on code: left to itself it reads and writes files, runs
// commands, searches the web, and tells its model of every skill, rule and server of tools it
// finds in the user's setup, and in Claude Code's and Cursor's. None of that is wanted for a
// question about a storm. So Storm gives it a home of its own, with a setup that is all but
// empty, and shares only the user's sign-in; and it takes its tools away as it is asked.

let grokHome = () => path.join(workDir(), 'grok-home'); // main.js names a place that lasts (`keep`)

/** The setup of Storm's own Grok home. The one server of tools is Storm's, started for each
    question; its address and key are handed over with the question. */
const grokSetup = () => `# Written by Storm, which asks Grok Build questions from here. Your own setup is in ~/.grok.
[features]
telemetry = false
feedback = false
session_recap = false
turn_summary = false
subagent_bundle = false

[skills]
ignore = ["~/.agents", "~/.claude", "~/.cursor", "~/.codex", ${JSON.stringify(path.join(grokHome(), 'bundled'))}]

[mcp_servers.storm]
url = "\${STORM_TOOLS_URL}"
bearer_token_env_var = "STORM_TOOLS_KEY"
`;

/** What Grok is run with: Storm's home for it, made ready, and the user's own sign-in, which
    stays where Grok keeps it, and is renewed there. */
function grokEnv() {
  const home = grokHome();
  const setup = path.join(home, 'config.toml');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(setup) || fs.readFileSync(setup, 'utf8') !== grokSetup()) fs.writeFileSync(setup, grokSetup());
  const others = ['CLAUDE', 'CURSOR'].flatMap((whose) => ['HOOKS', 'MCPS', 'RULES', 'SKILLS', 'AGENTS'].map((what) => [`GROK_${whose}_${what}_ENABLED`, '0']));
  return {
    GROK_HOME: home,
    GROK_AUTH_PATH: process.env.GROK_AUTH_PATH || path.join(process.env.GROK_HOME || path.join(HOME, '.grok'), 'auth.json'),
    GROK_DISABLE_AUTOUPDATER: '1',
    GROK_MANAGED_MCPS_ENABLED: '0', // the services the account is connected to
    GROK_MEMORY: '0',
    GROK_WORKFLOWS: '0',
    ...Object.fromEntries(others),
  };
}

/** The models the account can use. Grok says them when it is spoken to as an agent (a line of
    JSON for each message): first whether it is signed in, and a moment later, once it has
    asked xAI, the models, each with its name and the reasoning levels it takes, if any. With
    no word from xAI (this Mac is offline, say) they are the ones it last had, which are kept
    in Storm's Grok home; with none kept either, nothing is certain (`unsure`). */
async function grokModels(file) {
  const kept = path.join(grokHome(), 'storm-models.json');
  let found = null;
  const onLine = (line) => {
    let m = null;
    try {
      m = JSON.parse(line);
    } catch {
      return; // not a message
    }
    const state = m.method === '_x.ai/models/update' ? m.params : m.id === 1 ? m.result?._meta?.modelState : null;
    // Until it has asked, it offers one stand-in, "default".
    const listed = (state?.availableModels || []).filter((one) => one?.modelId && one.modelId !== 'default');
    if (listed.length) found = { listed, usual: state.currentModelId };
    else if (m.id === 1 && !m.result?._meta?.defaultAuthMethodId) found = { listed: [] }; // not signed in: there is nothing to wait for
  };
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'storm', version: VERSION } } };
  await run(file, ['--no-auto-update', 'agent', 'stdio'], { input: JSON.stringify(hello) + '\n', open: true, cwd: workDir(), env: grokEnv(), onLine, until: () => found, timeout: 6e3 });
  if (!found) {
    try {
      return JSON.parse(fs.readFileSync(kept, 'utf8'));
    } catch {
      return { list: [], unsure: true };
    }
  }
  const levels = ({ supportsReasoningEffort, reasoningEfforts } = {}) => {
    if (!supportsReasoningEffort) return [];
    const said = (Array.isArray(reasoningEfforts) ? reasoningEfforts : []).map((one) => one?.value).filter((one) => typeof one === 'string');
    return said.length ? said : ['low', 'medium', 'high'];
  };
  const offer = { list: found.listed.map((one) => ({ id: String(one.modelId), name: String(one.name || one.modelId), levels: levels(one._meta) })), usual: found.usual };
  if (offer.list.length) fs.writeFileSync(kept, JSON.stringify(offer));
  return offer;
}

/** Grok's own tools, which are not Storm's to allow: with `--tools` naming one and this taking
    it away again, none is left. Only the two that reach a server of tools stay, for a question
    that has Storm's to use. */
const GROK_OFF = ['read_file', 'ListMcpResources', 'FetchMcpResource'];
const GROK_REACH = ['GetMcpTools', 'CallMcpTool', 'search_tool', 'use_tool'];
let grokRuns = 0; // how many are under way

/** Grok takes instructions of a caller's own for some models and drops them for others, Grok
    4.7 on a subscription among them, with no more than a warning. So they lead the question,
    where every model reads them, and this stands where Grok's own, about code, would be. */
const GROK_PLACE = 'You answer inside Storm, a Mac app for writing threads of tweets. Each message begins with your instructions; what is asked comes after them.';

/** One question to Grok, in a folder made for it. It prints its work as a line of JSON for
    each event: the reply's words as they come, the tools it uses, and how it ended. `tools`
    are Storm's own, as for Codex: Grok reaches them at an address on this Mac that is there
    only while it is being asked, and only for who has the key. The words begin again after
    one, and the reply is what is said last. Grok writes down what was said; it is thrown away. */
async function grokTurn(file, { system, prompt, model, effort, tools = [] }, { onText, onUse, signal, timeout = 120e3 } = {}) {
  signal?.throwIfAborted();
  clearQuestions();
  const cwd = fs.mkdtempSync(path.join(workDir(), 'question-'));
  grokRuns++;
  let server = null;
  try {
    server = await serveTools(tools, onUse);
    fs.writeFileSync(path.join(cwd, 'question.txt'), joined(system, prompt), { mode: 0o600 });
    const off = tools.length ? GROK_OFF : [...GROK_OFF, ...GROK_REACH];
    const args = ['--prompt-file', 'question.txt', '--verbatim', '--output-format', 'streaming-json', '--no-auto-update', '--no-memory', '--no-subagents', '--no-plan', '--disable-web-search', '--tools', 'read_file', '--disallowed-tools', off.join(','), '--permission-mode', 'dontAsk', ...tools.flatMap((one) => ['--allow', `MCPTool(storm__${one.name})`]), '--system-prompt-override', GROK_PLACE];
    if (model) args.push('-m', model);
    if (effort) args.push('--effort', effort);
    let said = '';
    let over = false; // that message is over: the next words begin another
    let looking = false; // a tool was used, and nothing said since
    let wrong = '';
    let how = '';
    const onLine = (line) => {
      let event = null;
      try {
        event = JSON.parse(line);
      } catch {
        return; // not an event
      }
      if (event?.type === 'tool_call') looking = over = true;
      else if (event?.type === 'usage') over = true; // counted once for each message
      else if (event?.type === 'text' && event.data) {
        if (over) said = '';
        looking = over = false;
        said += event.data;
        if (said.trim()) onText?.(said);
      } else if (event?.type === 'error') wrong = String(event.message || '');
      else if (event?.type === 'end') how = String(event.stopReason || '');
    };
    const done = await run(file, args, { cwd, timeout, signal, onLine, env: { ...grokEnv(), STORM_TOOLS_URL: server.url, STORM_TOOLS_KEY: server.key } });
    if (/not signed in|not authenticated/i.test(wrong || done.err)) throw new Error('Grok Build is not signed in.');
    if (/\b(connect E[A-Z]+|ENOTFOUND|EAI_AGAIN|ECONN[A-Z]+|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|fetch failed|error sending request)\b/.test(wrong)) throw new Error('Grok could not be reached.');
    if (/refus/i.test(how)) throw new Error('Grok declined to answer this.');
    if (!wrong && !done.timedOut && !looking && said.trim()) return said.trim();
    // What it says of its own start is no reason.
    const words = done.err.split('\n').filter((line) => !/^\s*(warning:|Hooks loaded|.*still waiting for Grok)/i.test(line)).join('\n');
    throw new Error(reason(wrong.split('\n')[0] || words, done, 'Grok Build'));
  } finally {
    server?.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    if (!--grokRuns) for (const kept of ['sessions', 'agent-host/projects', 'agent-host/sessions']) fs.rmSync(path.join(grokHome(), kept), { recursive: true, force: true });
  }
}

/** Folders of questions that Storm was quit in the middle of: any too old to be under way go. */
function clearQuestions() {
  for (const name of fs.readdirSync(workDir()).filter((one) => one.startsWith('question-'))) {
    const dir = path.join(workDir(), name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > 2 * LONG) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}

/** Storm's tools for one question, served the way such tools are (MCP, over HTTP), on this Mac
    alone and behind a key made for the occasion. Resolves with { url, key, close }. */
function serveTools(tools, onUse) {
  const key = crypto.randomBytes(24).toString('hex');
  let used = 0;
  const use = async ({ name, arguments: input } = {}) => {
    const one = tools.find((t) => t.name === name);
    if (!one) return 'There is no such tool.';
    if (++used > pi.USES) return 'Enough has been looked up for one answer. Answer now, from what you have.';
    const takes = one.input ? z.object(one.input).safeParse(input ?? {}) : { success: true, data: input ?? {} };
    if (!takes.success) return `That is not what ${name} takes: ${takes.error.issues.map((i) => i.message).join('; ')}.`;
    onUse?.(one.name);
    try {
      return String(await one.run(takes.data));
    } catch (e) {
      return `That could not be looked up (${e.message}).`;
    }
  };
  const answer = async ({ method, params }) => {
    if (method === 'initialize') return { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'storm', version: VERSION } };
    if (method === 'tools/list') return { tools: tools.map(({ name, description, schema }) => ({ name, description, inputSchema: schema })) };
    if (method === 'tools/call') return { content: [{ type: 'text', text: await use(params) }] };
    return method === 'ping' ? {} : null;
  };
  const server = http.createServer(async (request, reply) => {
    try {
      if (request.headers.authorization !== `Bearer ${key}`) return reply.writeHead(401).end();
      if (request.method !== 'POST') return reply.writeHead(405).end();
      let body = '';
      for await (const piece of request.setEncoding('utf8')) body += piece;
      const { id, ...asked } = JSON.parse(body);
      if (id === undefined) return reply.writeHead(202).end(); // told, not asked
      const result = await answer(asked);
      reply.writeHead(200, { 'content-type': 'application/json' });
      reply.end(JSON.stringify({ jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Not available here.' } }) }));
    } catch {
      if (!reply.headersSent) reply.writeHead(400);
      reply.end();
    }
  });
  return new Promise((ok, no) => {
    server.on('error', no);
    server.listen(0, '127.0.0.1', () =>
      ok({
        url: `http://127.0.0.1:${server.address().port}/mcp`,
        key,
        close() {
          server.close();
          server.closeAllConnections();
        },
      })
    );
  });
}

// ---------- running a tool ----------

// An app opened from the Dock is not given the Terminal's PATH, so the usual homes of a
// command-line tool are looked in directly.
const HOME = os.homedir();
const BIN_DIRS = [path.join(HOME, '.local', 'bin'), path.join(HOME, '.claude', 'local'), path.join(HOME, '.grok', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(HOME, '.npm-global', 'bin'), path.join(HOME, '.bun', 'bin')];

function isProgram(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Runs a program to its end. Resolves with what it printed and how it ended; `timedOut` is
    set if it was stopped for taking too long. Rejects only if it could not be started, or
    was called off through `signal`. `onLine` is handed each line it prints, as it prints it;
    once `until` says yes, after a line, it resolves then and stops the program. `env` is
    added to what it is run with; with `open`, more could still be said to it after `input`,
    for a program that ends when nothing more can. */
function run(file, args, { input = '', cwd, timeout = 15e3, signal, onLine, until, env: added, open } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...added, PATH: [path.dirname(file), ...BIN_DIRS, process.env.PATH].filter(Boolean).join(path.delimiter) };
    const child = spawn(file, args, { cwd, env, signal });
    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;
    const end = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    let rest = ''; // the line still being printed
    child.stdout.on('data', (d) => {
      out += d;
      if (!onLine) return;
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) onLine(line.trim());
      // Told that what was wanted has come, it ends there, and the program is stopped.
      if (until?.()) {
        end({ code: 0, out, err, timedOut });
        stopTree(child);
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => {}); // it may be gone before it has read a word
    child.on('error', (e) => end(null, e));
    child.on('close', (code) => end({ code, out, err, timedOut }));
    if (open) child.stdin.write(input);
    else child.stdin.end(input);
  });
}

/** Stops a program and every program under it. A helper may have left its parent's group, so
    each is found by who started it and told to stop by itself; any that is still there a
    moment later, still the same program, is made to. */
function stopTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  let rows = [];
  try {
    const listed = execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 2e3 });
    rows = listed.split('\n').map((row) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(row)).filter(Boolean).map(([, pid, parent, name]) => ({ pid: Number(pid), parent: Number(parent), name }));
  } catch {
    // no list to go by: the program itself is still stopped
  }
  const under = (pid) => rows.filter((row) => row.parent === pid).flatMap((row) => [...under(row.pid), row]); // deepest first
  const helpers = under(child.pid);
  const tell = (pid, how) => {
    try {
      process.kill(pid, how);
    } catch {
      // gone already
    }
  };
  for (const { pid } of helpers) tell(pid, 'SIGTERM');
  child.kill();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    for (const { pid, name } of helpers) {
      try {
        // Only if this number is still that program: a number can be handed to another.
        if (execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 2e3 }).trim() === name.trim()) tell(pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
  }, 2e3).unref();
}

/** Where a tool lives: one of its usual homes, or wherever the user's own shell finds it. */
async function find(bin) {
  for (const dir of BIN_DIRS) {
    const file = path.join(dir, bin);
    if (isProgram(file)) return file;
  }
  try {
    // A login shell may print a greeting of its own first: the answer is the last line that is this program.
    const { out } = await run(process.env.SHELL || '/bin/zsh', ['-lic', `command -v ${bin}`], { timeout: 6e3 });
    const lines = out.split('\n').map((line) => line.trim());
    return lines.reverse().find((line) => path.isAbsolute(line) && path.basename(line) === bin && isProgram(line)) || null;
  } catch {
    return null;
  }
}

/** An empty folder for a tool to run in, so it has no project of the user's to look through. */
function workDir() {
  const dir = path.join(os.tmpdir(), 'storm-ai');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The last line of output that is a JSON object (Claude Code's result), or the last one
    that `fits`. */
function lastJson(out, fits = () => true) {
  for (const line of out.split('\n').reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const found = JSON.parse(line);
      if (found && fits(found)) return found;
    } catch {
      // not it: keep looking
    }
  }
  return null;
}

/** Why a tool gave no reply, in a line: its own last words, without colour codes. */
function reason(output, done, tool) {
  if (done.timedOut) return `${tool} took too long to reply.`;
  const lines = String(output)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const last = (lines.pop() || '').replace(/^error:\s*/i, '');
  return last ? last.slice(0, 400) : `${tool} stopped without a reply.`;
}

// ---------- endpoints ----------
// An endpoint is `{ url, key, model }`. Anthropic's own address is spoken to through its SDK;
// every other address is taken to speak the API OpenAI set, as Ollama, LM Studio and most
// others do: GET /models and POST /chat/completions under the address.

/** The addresses offered ready-made when a model is added. */
const PRESETS = [
  { name: 'OpenAI', url: 'https://api.openai.com/v1' },
  { name: 'Anthropic', url: 'https://api.anthropic.com' },
  { name: 'Ollama', url: 'http://localhost:11434/v1' },
  { name: 'LM Studio', url: 'http://localhost:1234/v1' },
];
const LOCAL = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1\])$/;

/** An address as typed, made whole: a scheme if it has none (http for this Mac, https
    otherwise), "/v1" if it names no path, and no slash at the end. Empty if it is no address. */
function address(typed) {
  let text = String(typed || '').trim();
  if (!text) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = (LOCAL.test(text.split(/[/:]/)[0]) || text.startsWith('[::1]') ? 'http://' : 'https://') + text;
  try {
    const url = new URL(text);
    if (!/^https?:$/.test(url.protocol)) return '';
    const isAnthropic = url.hostname === 'api.anthropic.com';
    const pathname = url.pathname.replace(/\/+$/, '') || (isAnthropic ? '' : '/v1');
    return url.origin + pathname;
  } catch {
    return '';
  }
}

/** What an address is, for the settings page: the name it goes by (a preset's, or its host),
    the host, and whether it is on this Mac. */
function place(url) {
  const at = new URL(url);
  const preset = PRESETS.find((p) => new URL(p.url).host === at.host);
  return { name: preset?.name || at.hostname, host: at.host, local: LOCAL.test(at.hostname) };
}

const speaksAnthropic = (url) => new URL(url).hostname === 'api.anthropic.com';
/** The SDK's client. Anthropic's address is left for the SDK to settle. */
const anthropic = (key, timeout) => new Anthropic({ apiKey: key, maxRetries: 1, timeout });

/** Why Anthropic gave no reply, in a line. */
function anthropicReason(e, model) {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return 'The API key was not accepted.';
  if (e instanceof Anthropic.NotFoundError && model) return `Anthropic has no model called ${model}.`;
  if (e instanceof Anthropic.RateLimitError) return 'Anthropic is turning requests away for now. Try again in a moment.';
  if (e instanceof Anthropic.APIConnectionTimeoutError) return 'Anthropic took too long to reply.';
  if (e instanceof Anthropic.APIConnectionError) return 'Anthropic could not be reached.';
  if (e instanceof Anthropic.APIError) return String(e.error?.error?.message || e.message).slice(0, 400);
  return e.message;
}

/** One request to an address that speaks OpenAI's API. Resolves with the JSON it sent back;
    rejects with a line that says what went wrong, in the server's own words where it gave any. */
async function call(url, tail, key, { body, signal, timeout, onEvent }) {
  const { host } = new URL(url);
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers.authorization = `Bearer ${key}`;
  let reply;
  let text = '';
  try {
    reply = await fetch(url + tail, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)].filter(Boolean)) });
    if (onEvent && reply.ok && /event-stream/.test(reply.headers.get('content-type') || '')) {
      // A reply sent piece by piece: each "data:" line is an event; "[DONE]" ends it.
      let rest = '';
      for await (const piece of reply.body.pipeThrough(new TextDecoderStream())) {
        const lines = (rest + piece).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          const sent = /^data:\s*(\{.*)$/.exec(line.trim())?.[1];
          if (!sent) continue;
          let event = null;
          try {
            event = JSON.parse(sent);
          } catch {
            continue;
          }
          if (event.error) throw Object.assign(new Error(String(event.error.message || event.error).slice(0, 400)), { said: true });
          onEvent(event);
        }
      }
      return null;
    }
    text = await reply.text();
  } catch (e) {
    if (signal?.aborted || e.said) throw e;
    throw new Error(e.name === 'TimeoutError' ? `${host} took too long to reply.` : `Nothing answered at ${host}.`);
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON: an error page, most likely.
  }
  if (reply.ok && data) return data;
  const said = typeof data?.error === 'string' ? data.error : data?.error?.message || data?.message;
  if (typeof said === 'string' && said.trim()) throw new Error(said.trim().slice(0, 400));
  if (reply.status === 401 || reply.status === 403) throw new Error('The API key was not accepted.');
  throw new Error(reply.status === 404 || reply.ok ? `${host} does not answer as a model API at this address.` : `${host} answered with an error (${reply.status}).`);
}

/** The models an endpoint lists, as `{ id, name, levels }`. Only Anthropic says which
    reasoning levels a model takes; elsewhere none are known, so none are offered. */
async function endpointModels({ url, key }, { signal, timeout = 15e3 } = {}) {
  if (speaksAnthropic(url)) {
    if (!key) throw new Error('Anthropic needs an API key.');
    try {
      const listed = [];
      for await (const m of anthropic(key, timeout).models.list({ limit: 100 }, { signal })) {
        const effort = m.capabilities?.effort;
        const levels = effort?.supported ? ['low', 'medium', 'high', 'xhigh', 'max'].filter((l) => effort[l]?.supported) : [];
        if (m.lifecycle !== 'retired') listed.push({ id: m.id, name: m.display_name || m.id, levels });
      }
      return listed;
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(anthropicReason(e));
    }
  }
  const data = await call(url, '/models', key, { signal, timeout });
  const listed = (Array.isArray(data.data) ? data.data : []).filter((m) => m && typeof m.id === 'string' && m.id);
  return listed.map((m) => ({ id: m.id, name: m.id, levels: [] })).sort((x, y) => x.id.localeCompare(y.id, undefined, { numeric: true }));
}

/** What a local model's reply says, without the thinking some write first between <think>
    tags; while that thinking is still being written, nothing. */
function answerOf(text) {
  const answer = text.replace(/^\s*<think>[\s\S]*?<\/think>/, '');
  const start = answer.trimStart();
  return start.startsWith('<think>') || '<think>'.startsWith(start) ? '' : answer;
}

/** Sends `{ system, prompt }` to an endpoint's model and resolves with the reply's text.
    `effort` is the reasoning level, for a model known to take one. The reply is asked for
    piece by piece: `onText` is handed its words as they come, whole so far each time. */
async function askEndpoint({ url, key, model }, request, { signal, timeout = 120e3, effort, onText } = {}) {
  const system = String(request?.system || '');
  const prompt = String(request?.prompt || '');
  let text = '';
  if (speaksAnthropic(url)) {
    if (!key) throw new Error('Anthropic needs an API key.');
    try {
      const stream = anthropic(key, timeout).messages.stream({ model, max_tokens: 8192, ...(system && { system }), ...(effort && { output_config: { effort } }), messages: [{ role: 'user', content: prompt }] }, { signal });
      let said = '';
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') onText?.((said += event.delta.text));
      }
      const message = await stream.finalMessage();
      if (message.stop_reason === 'refusal') throw new Error('Claude declined to answer this.');
      text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(anthropicReason(e, model));
    }
  } else {
    const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
    let said = '';
    const onEvent = (event) => {
      const piece = event.choices?.[0]?.delta?.content;
      if (typeof piece !== 'string' || !piece) return;
      said += piece;
      const answer = answerOf(said).trimStart();
      if (answer) onText?.(answer);
    };
    // A server that does not send piece by piece answers whole, as JSON, and is read that way.
    const data = await call(url, '/chat/completions', key, { body: { model, messages, stream: true }, signal, timeout, onEvent });
    const content = data ? data.choices?.[0]?.message?.content : said;
    text = answerOf(Array.isArray(content) ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : String(content ?? ''));
  }
  if (!text.trim()) throw new Error(`${model} gave no reply.`);
  return text.trim();
}

/** Proves an endpoint the same way as a tool: by getting a reply from its model. */
async function checkEndpoint(endpoint, { signal } = {}) {
  const started = Date.now();
  try {
    await askEndpoint(endpoint, CHECK, { timeout: 60e3, signal });
    return { ok: true, ms: Date.now() - started };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { ok: false, error: e.message };
  }
}

// ---------- a conversation ----------
// The chat (chats.js) sends a conversation, `{ system, messages, tools, note, model, effort }`:
// `messages` is all of it, oldest first, each { role, text }, the last of them the question;
// `tools` are Storm's own that the model may use as it answers, each { name, description,
// input, schema, run } (`input` as zod has what it takes, `schema` as JSON Schema); and `note`
// is the line that tells it of them, left out where it cannot have them. Each way in resolves
// with the reply's text. `onText` is handed the words being said now, whole so far: they begin
// again once a tool has been used, which `onUse` is told of by name.

const LONG = 300e3; // how long an answer may take, tools and all
const TURNS = 12; // how many times Claude may go between its tools and its answer
const joined = (...parts) => parts.filter(Boolean).join('\n\n');

/** A tool that takes one prompt is given the conversation as one: what was said before goes
    in ahead of the question, in order. */
function asOne(messages) {
  if (messages.length < 2) return messages[0]?.text ?? '';
  const before = messages.slice(0, -1).map((one) => `${one.role === 'assistant' ? 'You answered' : 'The writer asked'}:\n${one.text}`);
  return `This is a conversation with the writer. So far:\n\n${before.join('\n\n')}\n\nThe writer now asks:\n${messages.at(-1).text}`;
}

// Started from inside a Claude Code session, the app is handed that session's own variables,
// and a Claude Code run with them takes itself for the session's child and looks to it to be
// signed in. It is run without them, as it is when the app is opened from the Dock.
const SESSION = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_.+|CLAUDE_AGENT_SDK_.+)$/;
function surroundings(file) {
  const inside = Boolean(process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT);
  const own = Object.entries(process.env).filter(([name]) => !(inside && SESSION.test(name)));
  return { ...Object.fromEntries(own), PATH: [path.dirname(file), ...BIN_DIRS, process.env.PATH].filter(Boolean).join(path.delimiter) };
}

/** Claude, through Claude Code. Anthropic's Agent SDK runs it, with none of Claude Code's own
    tools and none of the user's own setup, and keeping nothing; Storm's tools run here. */
async function chatClaude(file, { system, note, messages, tools, model, effort }, { onText, onUse, signal, timeout = LONG } = {}) {
  const { query, tool, createSdkMcpServer } = await import('@anthropic-ai/claude-agent-sdk');
  const made = tools.map((one) =>
    tool(one.name, one.description, one.input, async (input) => {
      onUse?.(one.name);
      return { content: [{ type: 'text', text: String(await one.run(input)) }] };
    })
  );
  const stop = new AbortController();
  const off = () => stop.abort();
  if (signal?.aborted) off();
  else signal?.addEventListener('abort', off, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => ((timedOut = true), off()), timeout);
  // The SDK takes what is asked as a stream of messages when it is to run tools here.
  async function* asked() {
    yield { type: 'user', message: { role: 'user', content: asOne(messages) }, parent_tool_use_id: null, session_id: '' };
  }
  let said = '';
  let result = null;
  let errors = '';
  try {
    const events = query({
      prompt: asked(),
      options: {
        pathToClaudeCodeExecutable: file,
        systemPrompt: joined(system, made.length && note),
        ...(model && { model }),
        ...(effort && { effort }),
        tools: [], // none of Claude Code's own
        ...(made.length && { mcpServers: { storm: createSdkMcpServer({ name: 'storm', version: VERSION, tools: made }) }, allowedTools: tools.map((one) => `mcp__storm__${one.name}`) }),
        strictMcpConfig: true,
        settingSources: [], // none of the user's own Claude Code setup
        persistSession: false,
        includePartialMessages: true,
        maxTurns: TURNS,
        cwd: workDir(),
        abortController: stop,
        env: { ...surroundings(file), CLAUDE_AGENT_SDK_CLIENT_APP: `storm/${VERSION}` },
        stderr: (data) => (errors += data),
      },
    });
    for await (const one of events) {
      if (one.type === 'result') result = one;
      if (one.type !== 'stream_event') continue;
      if (one.event?.type === 'message_start') said = '';
      const delta = one.event?.delta;
      if (delta?.type === 'text_delta' && delta.text) onText?.((said += delta.text));
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    // Claude Code ends this way after a reply that is an error too: then the reply says why.
    throw new Error(reason(told(result) || errors || e.message, { timedOut }, 'Claude Code'));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', off);
  }
  if (result?.subtype === 'success' && !result.is_error && typeof result.result === 'string' && result.result.trim()) return result.result.trim();
  if (result?.subtype === 'error_max_turns') throw new Error('Claude went on looking through your storms without settling on an answer.');
  throw new Error(reason(told(result) || errors, { timedOut }, 'Claude Code'));
}
/** What a result that is no answer says went wrong: its own words, or the errors listed with it. */
const told = (result) => [result?.result, ...(Array.isArray(result?.errors) ? result.errors : [])].filter((one) => typeof one === 'string' && one.trim()).join('\n');

/** ChatGPT, through Codex's app server. A Codex that has no such server, or none that takes
    tools, is run the plain way, without them. */
async function chatCodex(file, { system, note, messages, tools, model, effort }, { onText, onUse, signal, timeout = LONG } = {}) {
  const prompt = asOne(messages);
  let used = false;
  try {
    return await codexTurn(file, { system: joined(system, note), prompt, tools, model, effort }, { onText, onUse: (name) => ((used = true), onUse?.(name)), signal, timeout });
  } catch (e) {
    if (signal?.aborted || e.final || used) throw e;
    return byId('chatgpt').askWhole(file, { system, prompt, model, effort }, { signal, timeout });
  }
}

/** Grok, through Grok Build. */
const chatGrok = (file, { system, note, messages, tools, model, effort }, { timeout = LONG, ...options } = {}) => grokTurn(file, { system: joined(system, tools.length && note), prompt: asOne(messages), tools, model, effort }, { ...options, timeout });
const CHATS = { claude: chatClaude, chatgpt: chatCodex, grok: chatGrok };

/** One turn of a conversation through a provider's own tool. */
async function chat(id, request, options) {
  const provider = byId(id);
  if (!provider) throw new Error('No AI is connected.');
  const file = await find(provider.bin);
  if (!file) throw new Error(`${provider.tool} was not found on this Mac.`);
  return CHATS[id](file, request, options);
}

/** Why an endpoint gave no reply, in a line: from what pi-ai or the address itself said. */
function endpointReason(said, { host, model, isAnthropic }) {
  const who = isAnthropic ? 'Anthropic' : host;
  if (/\b(401|403)\b|authentication_error|permission_error|invalid[ _-]?(x-)?api[ _-]?key|incorrect api key/i.test(said)) return 'The API key was not accepted.';
  if (isAnthropic && /\b404\b|not_found_error/i.test(said)) return `Anthropic has no model called ${model}.`;
  if (/\b429\b|rate_limit/i.test(said)) return `${who} is turning requests away for now. Try again in a moment.`;
  if (/timed? ?out/i.test(said)) return `${who} took too long to reply.`;
  if (/connection error|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(said)) return isAnthropic ? 'Anthropic could not be reached.' : `Nothing answered at ${host}.`;
  // The address's own words, where it sent any, out of what it sent them in.
  try {
    const sent = JSON.parse(/\{[\s\S]*\}/.exec(said)?.[0] ?? '');
    const own = typeof sent.error === 'string' ? sent.error : sent.error?.message || sent.message;
    if (typeof own === 'string' && own.trim()) return own.trim().slice(0, 400);
  } catch {
    // not JSON: as it was said
  }
  if (/\b404\b/.test(said)) return `${host} does not answer as a model API at this address.`;
  return said.replace(/^\d{3}:?\s*/, '').slice(0, 400) || `${who} gave no reply.`;
}

/** One turn of a conversation with an endpoint's model, through pi (pi.js). A model that turns
    tools down (many that run on this Mac take none) is asked once more without them. The key
    goes to the address it was given for and nowhere else: pi-ai is told where to go, so nothing
    set for other programs on this Mac can send it elsewhere. */
async function chatEndpoint({ url, key, model }, { system, note, messages, tools, effort }, { onText, onUse, signal, timeout = LONG } = {}) {
  const isAnthropic = speaksAnthropic(url);
  const { host } = new URL(url);
  if (isAnthropic && !key) throw new Error('Anthropic needs an API key.');
  const asked = await pi.describe(isAnthropic ? 'anthropic-messages' : 'openai-completions', model, isAnthropic ? 'https://api.anthropic.com' : url, { most: isAnthropic ? 8192 : 0 });
  const late = AbortSignal.timeout(timeout);
  const off = AbortSignal.any([signal, late].filter(Boolean));
  const once = (using) =>
    new Promise((resolve) => {
      let said = '';
      // An address that wants no key is sent none: pi-ai must be given something for one, so it is told to leave it out.
      pi.ask({ model: asked, key: async () => key || 'none', headers: key ? undefined : { Authorization: null }, instructions: joined(system, using.length && note), messages, effort, tools: using, signal: off }, (part) => {
        if (part.delta) {
          said += part.delta;
          const answer = answerOf(said).trimStart();
          if (answer) onText?.(answer);
        } else if (part.looking) {
          said = '';
          onUse?.(part.looking);
        } else resolve(part);
      });
    });
  let end = await once(tools);
  if (end.error && tools.length && !end.text && /tool|function/i.test(end.error)) end = await once([]);
  if (signal?.aborted) throw signal.reason;
  if (end.stopped || late.aborted) throw new Error(`${isAnthropic ? 'Anthropic' : host} took too long to reply.`);
  if (end.error) throw new Error(/declined|refus/i.test(end.error) && isAnthropic ? 'Claude declined to answer this.' : endpointReason(end.error, { host, model, isAnthropic }));
  const text = answerOf(end.text).trim();
  if (!text) throw new Error(`${model} gave no reply.`);
  return text;
}

// ---------- what main.js calls ----------

/** The providers as the settings page lists them, before anything has been looked for. */
const list = () => PROVIDERS.map(({ id, name, tool }) => ({ id, name, tool }));

/** Looks on this Mac for each provider's tool: whether it is installed, its version, and
    whether it says it is signed in. Only a reply proves a connection; see `check`. */
function inspect() {
  return Promise.all(
    PROVIDERS.map(async (p) => {
      const facts = { id: p.id, name: p.name, tool: p.tool, installed: false, version: '', signedIn: false };
      const file = await find(p.bin);
      if (!file) return facts;
      try {
        const [version, signedIn] = await Promise.all([run(file, ['--version']), p.signedIn(file)]);
        return { ...facts, installed: true, version: /\d+(\.\d+)+/.exec(version.out)?.[0] || '', signedIn };
      } catch {
        return facts; // found, but it would not run
      }
    })
  );
}

/** The models a provider offers, as `{ id, name, levels }` (`levels`: the reasoning levels the
    model takes, none if it takes none), the one it is first set to marked `usual`.
    Empty if its tool is missing or will not say. The last answer is kept, since this is
    asked every time the settings page is drawn; `fresh` asks the tool again. */
const offered = new Map();
async function models(id, fresh = false) {
  const provider = byId(id);
  if (!provider) return [];
  if (fresh || !offered.has(id)) {
    let list = [];
    let first = provider.usual;
    let unsure = false;
    try {
      const file = await find(provider.bin);
      const found = file ? await provider.models(file) : [];
      list = Array.isArray(found) ? found : found.list; // a provider may also name its usual model
      first = found.usual || first;
      unsure = Boolean(found.unsure);
    } catch {
      list = [];
    }
    const usual = list.find((m) => m.id === first) || list[0];
    if (unsure) return []; // asked again the next time
    offered.set(id, list.map((m) => ({ ...m, usual: m === usual })));
  }
  return offered.get(id);
}

/** Sends `{ system, prompt }` through a provider and resolves with the reply's text; `model`
    names the model, or is left out for the tool's own choice, and `effort` its reasoning
    level, likewise. `onText` is handed the reply's words as they come, whole so far each
    time, where the provider gives them. Rejects with a line that says what went wrong.
    `signal` calls it off. */
async function ask(id, request, { signal, timeout = 120e3, model, effort, onText } = {}) {
  const provider = byId(id);
  if (!provider) throw new Error('No AI is connected.');
  const file = await find(provider.bin);
  if (!file) throw new Error(`${provider.tool} was not found on this Mac.`);
  return provider.ask(file, { system: String(request?.system || ''), prompt: String(request?.prompt || ''), model, effort }, { signal, timeout, onText });
}

/** Signs in to a provider by running its tool's own sign-in: the tool opens its page in the
    browser and waits there until the user has finished, for up to ten minutes. Storm sees
    none of it; it only learns how the tool ended. `signal` calls it off, which stops the tool. */
async function signIn(id, { signal } = {}) {
  const provider = byId(id);
  const file = provider && (await find(provider.bin));
  if (!file) return { ok: false, error: provider ? `${provider.tool} was not found on this Mac.` : 'No such provider.' };
  const done = await run(file, provider.login, { cwd: workDir(), timeout: 600e3, signal });
  return done.code === 0 ? { ok: true } : { ok: false, error: done.timedOut ? 'Signing in took too long.' : reason(done.err || done.out, done, provider.tool) };
}

/** Proves a connection the only way that counts: by getting a reply. */
const CHECK = { system: 'This is a connection check from a writing app. Reply with one word and nothing else.', prompt: 'Reply with the single word: ready' };
async function check(id, { signal } = {}) {
  const started = Date.now();
  try {
    await ask(id, CHECK, { timeout: 60e3, signal });
    return { ok: true, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = {
  /** Where Storm keeps a home for a tool that needs one of its own (Grok Build). */
  keep: (place) => (grokHome = place),
  list,
  inspect,
  models,
  /** A provider's models if they have been asked for already, else null: nothing is run. */
  known: (id) => offered.get(id) || null,
  ask,
  check,
  signIn,
  has: (id) => Boolean(byId(id)),
  pageOf: (id) => byId(id)?.page || null,
  presets: PRESETS,
  address,
  place,
  endpointModels,
  askEndpoint,
  checkEndpoint,
  chat,
  chatEndpoint,
};
