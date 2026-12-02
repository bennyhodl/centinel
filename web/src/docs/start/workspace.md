# The workspace

The workspace is Centinel in a browser. It is where you search the corpus, read what was
collected, decide what is noise, check the model's work, and see what it all cost. Most
people never need more than this and the install.

```bash
centinel web
```

That serves the page at `http://127.0.0.1:8787/web` and opens it. Nothing else starts: no
scheduler, no collection. Opening the workspace to look at a corpus is not a request to
change it.

## What is here

The sidebar groups the pages. It opens with their names; the toggle at the top folds it to
a rail of icons, and it stays the way you left it. On a phone it is behind the button at the
top left.

| Group | Page | What it is for |
|---|---|---|
| | **Search** | Find documents by their words, narrowed by source, usage, classifier score and address. [Searching](../use/search.md) |
| | **Graph** | Explore sources and the hosts their pages link to. |
| | **Rolodex** | The people the archive names by linking to them. [Rolodex](../use/rolodex.md) |
| Collect | **Sources** | What the archive collects: investigate an address, add it, edit its settings, run it, see what each source holds and where it links off-site. The **+** menu also has **Ingest URLs**, which archives specific URLs under an existing source; extract and index them afterwards from the source page. [Sources](../operate/sources.md) |
| | **Schedules** | Create, edit, pause and run collection schedules. [Schedules](../operate/schedules.md) |
| | **History** | Inspect collection attempts across sources and schedules, and repeat their source scope. |
| Classify | **Classifiers** | Write the questions that sort the corpus, and run them. [Classify](../use/classify.md) |
| | **Runs** | What each run asked, decided and cost. [Runs](../use/runs.md) |
| | **Review** | Check the model's answers one document at a time. The number beside it is how many wait for a person. [Review](../use/review.md) |
| System | **Health** | Check required binaries, model servers, corpus storage and scheduler status. The wrench at its top opens **Vector maintenance**: verify vectors, review a repair, and re-embed missing chunks. |
| | **Spend** | Check model usage and costs. [Spend](../use/spend.md) |
| | **Agents** | **Connect** has the command that gives Claude, Cursor or another client this corpus; **Skills** has the jobs an agent can do end to end, installed with one command. [Agents and programs](../use/agents.md) |

Collect, Classify, Health and Spend appear only for administrators. Graph is available to
every approved user; its Refuse, Allow and Investigate controls require an administrator. Opening a result takes you to the reader, which shows the document as it was collected
beside the text that was extracted from it. [Reading a document](../use/read.md)

At the foot of the sidebar is whatever is running on this store, such as a classifier run
or a collection — including a `centinel run` typed in a terminal: a line each, with a ring
for how far along it is. Click one to follow its log. Below it is your account: open it for
**Accounts** (administrators approve or revoke access there), documentation, the light and
dark toggle, this page's version and signing out.

Press `/` on any page to put the caret in its search or find box. A button that is only an
icon says what it does when the pointer rests on it; once one has, its neighbours answer at
once.

## Administrator actions

Collection, classifier and system controls require an administrator's browser session.
Readers and MCP clients cannot start these actions. Sources also provides settings and
individual extraction, transcription, indexing and embedding stages.

Saving a schedule applies it to subsequent fires when this server runs the scheduler.
`centinel web` and `serve --no-schedule` can save schedules but leave automatic collection
disabled. Start `centinel serve` to fire them.

History reruns repeat the attempt's source scope using current defaults. They do not
replay the original flags, which older journal records do not retain. Vector maintenance
repairs derived data and preserves archived documents and source logs.

## Where it runs

`centinel web` opens a server of its own on this machine. If a `centinel serve` is already
answering on that address, it reuses that server, but only when it is the same build of the
same version on the same corpus. Anything else is refused by name, so the page you opened is
never quietly talking to an older process. A banner at the top of the page says so if the
page and the server disagree about the version: stop the old one, start it again, reload.

`centinel serve` serves the same page at `/web`, together with MCP and the schedules, so a
corpus that collects on a timer also has a workspace. See [The server](../operate/serve.md).

To use this machine's page on a corpus that lives elsewhere:

```bash
centinel web --server https://box.tailnet.ts.net
```

No local store is opened. Both machines must run the same release.

## Next

[Your first corpus](first-corpus.md) walks from nothing to a corpus you can search in the
workspace.
