# Domain language

The words this codebase uses, and what they are load-bearing for. The nouns come from
`docs/SPEC.md` §4; this file is where they get sharpened as the code makes them real.

A term earns a place here when getting it wrong would produce working code that records
something false.

## Acquisition

**Source** — a trait, not an entity with a `kind` field. The one thing that varies between
a crawled website and a YouTube channel, quarantined behind `enumerate` and `acquire`.
Everything downstream of acquisition is a shared model. *Why it matters:* the alternative
is a `kind` field and a `match` on it at every stage, which is what the codebase had
before the trait had implementations — nine sites that a third kind would have had to
find.

**Adapter** — a concrete `Source`. `SiteSource` and `ChannelSource` today; `ApiClient`
(Legistar/OData) is the shape they were built to leave room for. Lives in
`crates/centinel-core/src/sources/`.

**Enumerate** — produce the complete Resource set a Source declares. A sitemap walk, a
playlist listing, a paged query. Always a full snapshot, never a delta. Distinct from
"discover", which is the *verb the user types* for enumerate-and-record.

**Acquire** — retrieve everything one address holds. Returns a **list**, because a video
is one address holding metadata, captions and audio. An earlier interface returned one
blob and no adapter could implement it — that mismatch is why the trait sat unimplemented
while its job was done twice by hand.

**Artifact** (`Acquired`) — one thing retrieved, at its own address. A page is one; a
video is up to three. Each becomes its own Observation with its own history.

**Enclosure** — a document a page carries at its own address rather than contains: the PDF
a CMS renders in a viewer, an RFQ's attached drawings. Found in the page's HTML, fetched
during `acquire`, and stored as its own Artifact with its own Observation and history.
*Why it matters:* without it the page is a wrapper that enters the corpus looking collected
and carrying nothing — on `tampa.gov`, 915 of 1005 pages whose extracted text was a date
and a print notice, with the proclamation itself at an address nothing had fetched. **One
level, same host.** The page's own HTML is scanned and what comes back is not, because a
second level makes acquisition a recursive crawler with no snapshot to bound it — and that
is `enumerate`'s job, which is where a *complete* address set comes from. **Once per
pass.** An enclosure meets the same test as an address discovery listed, the pass's
`Frontier`: fetched by the first page that links it, left alone by the rest, and held
across passes like any observed address. The link from each page stays in that page's
stored markup.

**Feed entry** — one item of an RSS or Atom feed, or one event of an iCalendar file, stored
as its own artifact at `<feed>#entry=<id>`, holding the bytes the feed served for it. The id
is the publisher's (`guid`, Atom `id`, `UID` + `RECURRENCE-ID`). *Why it matters:* a feed
carries text its article pages refuse to serve, and storing the entry as cut from the feed
keeps the provenance true — nothing claims the article page was fetched. A feed is a
**window**, not an archive, and the run says so.

**Crumb** — an off-host link **recorded and not followed**: the host, how many links point
at it, how many pages carried them, and one address to look at. The other half of the
enclosure rule above — a link that leaves the host is not fetched, it is *named*. *Why it
matters:* one Source per exact host is what bounds the walk, and following an off-host link
automatically is how the walk of one site becomes a walk of the internet. The recursion is
cut by a person, one time per host rather than once per page, and it is fractal: every
crumb promoted becomes a Source that drops its own.

**Written where the page is in hand.** `collect` scans each page as it stores it and appends a
row to `crumbs/<source>.jsonl` — the markup is in memory and its `<a>` tags are already being
walked for enclosures, where the off-host ones were dropped uncounted. *Why it matters:*
asking becomes a read of one file. Measured on 5,000 pages: 0.05s from the ledger against 8.8s
from the blobs.

**A crumb is derived; the ruling on it is truth.** The ledger is derived and the blobs stay the
floor beneath it: a link is parsed out of immutable bytes, so a missing row is never a wrong
answer, and a scanner bug is repaired by deleting the file. `crumbs` reads the ledger alone,
reports how many pages have no row, and names `--rescan`, the one pass that reads blobs and
writes them down — because a quietly incomplete answer is the failure to avoid, and a
nineteen-thousand-blob backfill behind every click of a web page is not the way to avoid it.
A row is keyed by the page's **address** and answers only for the blob the log says is
current: keyed on the blob alone, two pages with identical bytes got each other's row. It is the same guarantee that lets `extract` drop an `href` from the
derived text. Nothing in a page, though, records that a person looked at `facebook.com` and
refused it, so a **Ruling**
(`ignore` / `allow`) is appended to `decisions.jsonl` as truth. Without it every pass
re-offers every host already rejected, which is the one fault that would make the list not
worth reading twice. Rulings are **corpus-wide**, which is why they are not `LogRecord`s:
"this host is not a Source" is not a fact about Tampa, and filed per Source the hosts every
city links would need refusing once per city.

**Mention** — a link that names somebody: a `mailto:` (or Cloudflare's protected form of
one), a profile on a social platform, or any link whose text is a person's name. Written on
the same ledger row as the page's crumbs, by the same walk over the same `<a>` tags, so it is
derived the same way and repaired the same way. A row with no `mentions` was written before
they were read, which is a different answer from an empty list — the Rolodex counts those
pages rather than reading them as pages that name nobody. Names in running text are not
mentions: finding them is a model's question, not a scan's.

**Rolodex entry** — a **name as written**, keyed on its lowercased spelling with titles
dropped, and not a person. *Why it matters:* the rule that makes a Resource an address
applies here too. Two Jane Does in two cities are one entry and `Jane A. Doe` is another,
because merging people on anything fuzzier is identity resolution, and a wrong merge
corrupts the record quietly. The entry carries the sources and pages that named it, which
is what lets a person tell two people apart.

**Rolodex verdict** — Jev's answer, once per entry, to whether it is a person's name, kept
in `rolodex/verdicts.jsonl`. *Why it matters:* the test of a name is a shape and a word
list, and a menu passes it (`Media Kit` holds `Kit`). The answer, not a deletion, is what
takes an entry out: mentions are re-derived by every `crumbs --rescan`, and a deleted one
would come back. A cleanup pass asks only entries with no verdict, so it costs nothing when
nothing new was collected, and it depends on no `run` having happened.

**Standing** — whether a crumb still wants a person: `open`, `ignored`, or `collected`.
Already collected beats already refused, because a host that became a Source is answered by
the corpus and an old `ignore` on it is stale rather than binding. `open` is the honest
default: `investigate` reads no store, so every crumb it names is one nothing has said
anything about yet.

**Claimed host** — a host a defined Source answers for: its definition's site host, or any host
its log has observed. One function, `crumbs::claimants`, walking the catalogue, answers it for
`crumbs`, the graph and the host card, so a host cannot be a Source on one page and an open
crumb on another. A channel claims none: `youtube.com` holds every channel there is, and
marking it answered would hide the crumbs that point at a channel nobody has added.

**Marker** — the address whose presence in the log proves a Resource was acquired. The
page itself for a site; the *metadata* sub-resource for a video. The single line on which
resumption varies. *Why it matters:* keying resumption on captions would re-fetch a whole
catalogue every run, because ~7% of a real council channel has none and never will. An
enclosure is the same case one level down: a page whose attachment 404s is still a page we
have, and keying on the attachment would re-fetch the page forever.

**Refusal** — an acquisition that failed, carrying a `Liveness` rather than an error type.
Because the caller's job is to record *what kind* of failure this was, not to propagate
it. A WAF 403 and a 404 are the same `Err` and completely different facts. One type for
HTTP and `yt-dlp` alike.

**Content kind** — one word for what a blob *is*, and deliberately coarser than its
format. `document` covers Word, PowerPoint, OpenDocument, RTF and EPUB, because
extraction asks all five the same question. It is decided from a 4 KB head, so it can
only ever answer what the first bytes prove: a `.docx` and a `.pptx` are both
`zip-container` until something reads the ZIP central directory at the *end* of the file.
*Why it matters:* the precise format is a **different question, answered later**, by
`extract_document`, which holds the whole verified blob. Sharpening the kind instead —
making it say `docx` — would put a guess in the record at the one point where nothing has
read enough of the file to know, and every stage downstream would carry the guess.

Coarse is not merged, though. `captions` is a YouTube `json3` track and `webvtt` the track a
meeting publisher's player loads (Granicus, `/videos/{clip}/captions.vtt`): a server calls
them `application/json` and `text/vtt`, they are named `.json` and `.vtt`, and each has its
own reader. The reader that spoke is the record's account of who wrote the words, so one
kind for both would have recorded a publisher's captioner as YouTube's speech recognition.

It is a **type**, in `content`, and the four questions it answers — *what is this*, *what
would a server have called it*, *what should the file be named*, *is it worth fetching on
its own* — are all projections of one table. They were five tables in three modules that
no compiler related to each other, so adding a kind meant ten edits and the compiler asked
for none: the arm `materialize` was missing is why every caption track landed in `current/`
as `.bin`, and the one `enclosure` was missing would mean the document at the end of a link
is never fetched at all. Both failures are silent and both look like a site that had
nothing. The word in the record stays a string, because the log is append-only and a store
written by a newer build holds kinds this one has never heard of.

**Declared vs inferred type** — a `content-type` a server sent, against one read off a
filename. Both feed `ContentKind::classify` and only the first is evidence. It matters because a
file read off disk has no headers, and for the formats whose first bytes are ordinary text
— `.csv`, `.json`, `.txt` — magic bytes alone reach `other` and no extractor claims them,
so the same bytes a server calls `text/csv` become unreadable the moment they arrive as a
path. So `check` infers one from the extension and says that it did: presenting a guess as
a header would put a filename's opinion where the archive expects a server's.

**A name is the last evidence consulted, never the first.** `classify` asks the declared
type, then the magic bytes, and only where both came back empty does it read the extension
off the *served address*. That last step is not a softening of the rule above: it is
reached only when there is no header worth the word — `application/octet-stream` is IIS's
default for an extension missing from its MIME map, not a claim about the content — and no
evidence in the bytes, because the formats this rescues are the ones whose first bytes are
ordinary text. Without it, 2.2 GB of `.csv` on one Florida clerk's file server was
collected, classified `other`, claimed by no reader, and recorded Underivable in silence.
What stays forbidden is a *supplied* filename outranking a server that declared something
real, which is the case the rule was written for.

**A header can name a program rather than a format.** A server's header names the
program it wants to open the file, which is not always the format: `text/xml` is often a
feed, and `application/vnd.ms-excel` over plain text is a CSV, which is how a server gets
Excel to open one. VoterFocus serves every campaign finance export that way, and the
spreadsheet reader opens only OLE and ZIP workbooks, so believed, the header made each one
Underivable. A spreadsheet type is read as CSV only where the bytes prove no format and
hold no NUL; a real workbook under it is still a workbook.

**Note** — a line of provenance a Source wants shown, and how it should read. Lets a
report print which sitemaps were walked or which channel tabs returned nothing without the
renderer learning what a sitemap or a tab is. A new adapter explains itself through this
and edits no renderer.

## The store

**Truth vs derived** — the truth is every fact no replay of the others can recover:
`blobs/` and `log/` are what the world served, `runs/` is what this machine attempted (a
quiet run writes nothing to `log/`, so "the schedule fired and everything was current"
lives only here), `decisions.jsonl` holds corpus-wide crumb rulings,
`rolodex/verdicts.jsonl` holds Jev's answer to whether each Rolodex entry is a name, and `workspace/`
holds saved classifier questions and, in `workspace.db`, every classifier run and answer,
every review, and a person's usage overrides. `spend/` holds every model call — Jev,
OpenRouter and local — with its tokens and what it cost on the day. `current/`,
`centinel.db` and `chunks.lance/` are derived and can be rebuilt from them. *Why it matters:* it is what makes the index disposable and the corpus
something you can hand to somebody with `rsync`.

**Classifier workspace** — `workspace/questions.jsonl` holds versioned atomic questions.
`workspace/workspace.db` holds every run with its results, the latest answer per question
and version, every review, a person's usage overrides, and — materialized from those under
the current questions, one transaction per scored document — each document's tags,
exclusion, scores and open follow-ups. `centinel.db` attaches it as `ws` and reads it;
nothing is cached in the index and there is no commit step. The JSONL ledgers a store
wrote before (`runs.jsonl`, `decisions.jsonl`, `reviews.jsonl`) are imported once on first
open and never written again. *Why it matters:* an answer is live in search the moment it
lands, a moved threshold re-decides every stored answer without sending text to Jev
again, and deleting or rebuilding the search index loses no answer and no verdict.

**Usage override** — a person's include or exclude of one document, from a review or a
restore, standing until a person says otherwise. Without one, the current policy decides
exclusion from the stored answers. *Why it matters:* the operator's word outranks the
model's and survives every rerun and every threshold change.

**Tag** — what the policy says a document is, spelled the way `search --tag` takes it: a
yes-or-no question's id, or `choice:option`. A person's verdict beats the model's for the
question it answers; the model's stands for the rest. *Why it matters:* one spelling joins
the review tool, the workspace, the vector rows, the CLI and the MCP tool, so a tag seen
on a result is the filter for the next search.

**Meaning vs policy** — a question's meaning is what Jev is asked: the wording, the kind
(noul or choice), and each option's id and description. Its policy is what the program
does with the answer: the threshold, the review floor, and each action. Meaning is
versioned; policy is not. *Why it matters:* a stored score is valid only for the meaning
it answered, and any policy can be applied to it again for free.

**Junk gate** — the choice `page_kind` that decides whether a document is a record, service
information, or junk (navigation, calendar or directory, unreadable). Its junk options
are summed against one threshold. It is a usage decision, like every classifier: it
excludes from search and embedding and never from the archive.

**Review band** — the scores from a question's review floor up to its threshold. A
document in it is held for a person to look at. It is neither excluded nor tagged.

**Derived is not the same as cheap.** Everything derived is rebuildable; only some of it
is rebuildable over a coffee. `centinel.db` is minutes. `chunks.lance/` is **a day** on a
400,000-chunk corpus, because rebuilding it means inference over the whole thing. Both are
safe to delete in the sense that nothing evidentiary is lost, and one of them is a very
expensive thing to delete by accident — a distinction worth keeping, because SPEC §5.2
used to spend a whole architecture on it (a separate durable embedding cache) and that
architecture did not survive being measured. Backing up the vectors is `cp -R`.

**Replay** — one Source's log, read once and answerable many times. Every derived view —
liveness, the latest Observation per Resource, what was derived from what — is an
in-memory scan over the records that one disk read produced. A `Replay` is a **snapshot**:
it answers what the log said when it was read, so a caller that appends and wants to see
the append takes a new one.

**Summary** — one Source's replay, added up and written to `summaries/<source>.json` beside
the length of every month file it was read from. The log is append-only, so a file's length
is its version: while the lengths match the summary *is* the replay, and when they do not
the next reader replays and writes it again. `source list`, the Sources page and `crumbs`
read it; `centinel list` replays and reports the same count. *Why it matters:* a list of
sixteen sources is a `stat` per source rather than a parse of 50 MB of logs, and there is
still one owner of the number — the fold over the log — so no two surfaces can disagree.
Rebuilt on read rather than maintained on append because the counts are sets, and a set
kept current per line is quadratic over a collect.

**Icon** — the favicon a host serves, kept in `icons/<host>.<ext>` so the web can draw it beside
every source and host. Fetched once, when the page first asks, and never by a collection run:
it is not corpus, so it has no Observation and no log line. A host with no icon is recorded as
*none, checked at T* and not asked again for a week. *Why it matters:* it is the one thing the
store fetches on a person's behalf rather than the operator's, so only a host the store already
knows (a defined source, or one a crumb names) is ever requested, and no third-party icon
service is asked — it would learn every host the archive follows.

**The layout** — where each thing lives under the store root is named in `store` and
nowhere else. A path spelled out by a caller is a second, unenforced copy of this file's
header: a source's definition is `Store::definition_path`, its log `Store::log_dir`, an
investigation `Store::investigation_dir`. The same goes for how a file is replaced —
`store::write_atomically` is the one write-then-rename, used by the catalogue, the config
editor, the derived caches and the blob pool, so a crash leaves the old file or the new one.

**Store root** — *which* store, and the one question `store` does not answer: it is
handed a root. `config` decides it, from `--root`/`$CENTINEL_ROOT`, then `root` in the
config file, then `~/.centinel`. *Why it matters:* the root is the identity of the
corpus, and it defaulted to `.centinel` in the **working directory** — so `centinel run`
from two directories built two corpora that shared no blobs, answered no search against
each other, and looked identical from the inside. A default in `$HOME` is what makes "the
store" a thing there is one of.

**Head read vs whole read** — `get_blob` reads the whole file and verifies it against its
address, because this is an evidentiary archive. `blob_head` reads the first few kilobytes
and verifies nothing, because a partial read cannot be checked against a whole-file digest.
Classification uses the second; anything shown to a person or written back into the record
uses the first.

## What still needs doing

Every stage computes its own work list as a **subtraction**, and none of them keeps a
checkpoint. That is what makes the pipeline resumable — and it means each stage's skip
predicate has to be exactly right, because a wrong one either redoes work forever or skips
work that was never done.

| Stage | What it subtracts | Where the answer lives |
|---|---|---|
| collect | observed markers from the latest DiscoveryRun | the log |
| extract | blobs with a Derivation **of bytes**, or an Underivable, from the latest Observations | the log |
| transcribe | blobs derived by the transcriber — tool `transcription`, or `whisper.cpp` before the server took over — from the audio blobs | the log |
| index | **placements** already written, per address | `centinel.db` |
| embed | stored rows, one per chunk placed in a document, from the index's placements; a vector is copied from another document's row before a model is asked | `chunks.lance/` |

**Underivable** — a derivation that was attempted and produced nothing. The peer of
`ResourceStatus` on the derivation side, and it exists for the same reason: a `Derivation`
always has bytes, so "we tried and there was nothing to get" needs its own record. Without
it the extract predicate could only ever be "a Derivation exists", which is never true for
an audio file — so every one of them was read, hashed and re-attempted on every run.

**Derivation of nothing** — the empty blob recorded as derived text, which is the above
invariant broken rather than a thing that exists. It matters because of *which* record it
is: the version switch below is carried on the Underivable, so a verdict mis-filed as a
Derivation is beyond the reach of the one mechanism for revisiting it, and `--refresh` over
the whole corpus is the only way back. So the empty blob is excluded from the extract
predicate — an append-only log cannot un-write the 490 a past run already recorded — and no
bytes is turned into an Underivable at the **write site**, not in the reader that happened
to get it wrong, because every reader can get it wrong the same way.

**Pipeline version** — carried on every Underivable. A verdict belongs to one pipeline at
one version and says nothing about the next; bumping it is how a better extractor gets
another go at what an older one gave up on.

**Primary and fallback reader** — two tools for one kind, tried in order, and the record
names whichever one spoke. `pdf-inspector` is primary because it produces markdown, and
headings become the chunk heading path; `pdftotext` is the fallback because flat text beats
none. *Why it matters:* a page flagged `pages_needing_ocr` is a claim about what the reader
could **decode**, not about what the page **holds**, and reading the first as the second
wrote off 168 of 490 PDFs that had a text layer all along — an executive order, signed
minutes, a 315,000-character action plan. A fallback is not a second guess at the same
question; it is the admission that the first tool's silence was never evidence.

**Marked region** — the part of a page the page itself declares to be its content:
`<main>`, `[role=main]`, `#main-content`, `.main-content`, `<article>`, widest first. The
**first** reader for HTML, ahead of readability, because readability is a guess about where
the content is and this is the page's own answer — 298 of 300 measured documents carry a
marker. *Why it matters:* it is a rule about HTML, not about a vendor, so it is a `Reader`
in the list and not a registry in front of it. It had its own registry for one commit, and
that registry opted out of every invariant below: `recovered_by_fallback` was hardcoded
false for the reader that handles 99% of HTML, a recognised-but-empty read left no note,
and `extract` and `derive` returned different text for the same bytes because only one of
them consulted it. A reader that answers nothing falls through, which is the same contract
every other reader is held to and needed no new mechanism to state.

**The order is data**, in `extract::readers_for`, and there is one definition of *produced
nothing* (`produced_text`) for every pair. It was three mechanisms — a `bool` for PDF, a
free-text note for HTML, a re-route for documents — which meant each pair decided for
itself what failure meant, and one of them decided wrong: `derive` returned before the
fallback whenever the primary said `Unextractable`, which is exactly the verdict
`extract_pdf` files for a PDF whose text layer `pdf-inspector` cannot see. So the fallback
that entry describes could not be reached by the 168 documents it was written for. Written
once, the predicate can be wrong once; written per pair, it is wrong per pair. A second
reader for a new kind is now an element in a list rather than a fourth mechanism, and
`recovered_by_fallback` counts every kind's fallback rather than only PDF's.

**Contained reader** — an in-process parser (`pdf-inspector`, `anydoc`, `calamine`) that
`derive` runs in a child of the centinel binary, so a **deadline** can stop it. *Why it
matters:* a reader on a thread cannot be stopped, only stopped waiting for. One PDF held
`pdf-inspector` for nine minutes on its 17,162 font subsets, every pass met it again, and
every source behind it waited (FIELD-NOTES, Fault 10). A child past its deadline is killed,
which gives back the core and the memory. The reader then counts as having produced nothing:
the next reader in the list takes the document, and the verdict names the stop. It takes no
new mechanism, which is the reader-list contract above doing its job.

**Memory budget** — how much one process may hold at once: `--memory`, else
`[resources] memory`, else three quarters of the smaller of the machine's memory and its
cgroup's limit. Read once at start, owned by `memory::Budget`, and shared by every op the
process runs. *Why it matters:* readers scale with cores and their cost scales with the
document, so a fixed count of them died on a 3.3 GB VM and idles on a 64 GB one (FIELD-NOTES,
Fault 9). One figure replaces a knob per stage, which would hand the operator that
arithmetic and still die on a wrong guess.

**Reservation** — room taken from the budget before a unit of work and given back when it
ends: extract's per document, at `memory::read_cost` of its size, and a fetched body's at its
declared length, or the size ceiling while the server has not declared one. A full budget
makes the next unit **wait**, so a small machine runs slower instead of being killed. A unit
holds one reservation at a time, and one larger than all the room is cut to all of it,
so it runs alone rather than never. An estimate, not a measurement: a document's size
is a poor predictor of its parse, so up to 16 MiB the estimate takes the worst ratio seen
(40×), and past it the slope the measurements fall to (8×). A contained reader still offers
itself to the OOM killer for the document it is wrong about. Reservations share the
**room**: the budget less the Lance caches it sizes, which are held beside the work.

**Chunk geometry** — the target and overlap sizes chunking uses. Load-bearing far outside
chunking, because a `chunk_hash` hashes the chunk's *text* and the geometry decides the
text. Changing it produces a wholly different set of hashes, so the old chunks stay in the
index and every vector in the cache is orphaned. The index records the geometry its hashes
were built with, and refuses a change that is not a rebuild.

**Embedding batch** — the chunks `embed` sends in **one request** to the embedding
server: `[inference.embed] batch`, 64 by default, `--batch N` for one run. Not the same
thing as **requests in flight** (`concurrency`), which hides the round trip, and not the
same word as the row below: a write batch is chosen by what must commit together, an
embedding batch by what one request should carry. How the server packs a request onto its
hardware — the physical pass, the KV cache, the GPU — is the server's tuning, set once for
its machine. When embedding ran in-process those were this binary's problem, and measured:
an uncapped physical pass (`n_ubatch`) gave NaN vectors at ~12,000 tokens and a Metal
segfault at ~38,000, which is why the llama-server command the `--adopt` refusal prints
still passes `--ubatch-size 2048`. A batch the server fails is **bisected**, so one chunk it
will not take costs a dozen requests rather than the whole batch.

**Endpoint** — one capability's server: embed, rerank or transcribe, each a `base_url`, a
model and, for a server that wants one, the name of the environment variable holding its
key, from `[inference]`. The default is llama-server on `127.0.0.1:8080`. *Why it matters:*
§2.1 as amended is a statement about where the operator pointed it — a server on this
machine keeps the promise that nothing leaves; a `base_url` elsewhere sends chunk text,
queries or audio there, and the config file is the one place that says so. Nothing falls
back to a server the operator did not name. Before `[inference]` the one exception was an
`openrouter/…` model id, which routed embedding to openrouter.ai; it is now an endpoint
like any other.

**Space** — what a stored vector is comparable with: the model **and** the server that ran
it, recorded in the vector table's schema (`centinel.model_id`, `centinel.endpoint`). The
same weights at two quantizations, or behind two servers' pooling, are close and not
identical, and the difference shows up only as worse rankings — so two spaces share no
table until `centinel embed --adopt` has measured that they agree: every one of up to 32
sampled chunks at cosine ≥ 0.99. A table written before `[inference]` has no endpoint;
its model id alone says where it came from — `qwen3-embedding-4b` meant weights in this
process, `openrouter/…` meant OpenRouter.

**Write batch** — the rows `index` commits as a unit, and it is **one document**, because
that is the unit the row above subtracts. A batch is chosen by the skip predicate, not by
what makes the writer fastest: widen it to span documents and a crash mid-batch leaves
placements for a document the predicate will nonetheless call done — a page collected,
extracted, and absent from every search, which is the defect the *per address* in that row
already exists to prevent. Narrow is merely slow: a commit is a WAL checkpoint and an FTS5
flush, and one per row paid both 450,000 times on a corpus of this size.

## The run report

**Tally** — the numbers one stage produced, folded across however many calls it took. Two
kinds of figure, and confusing them records something false:

| | | |
|---|---|---|
| **count** | work *this run* did | two calls **add** — 30 chunks + 30 chunks is 60 |
| **total** | what the store now *holds* | two calls do **not** add — the last answer wins |

`total_chunks` is the size of the whole index, so summing a three-source run's three
answers would report the index as three times its size.

**Partial failure** — a corpus-wide stage where some targets failed and others did not.
Each stage used to return on the first error, so one broken source left every source behind
it underived and unmentioned — the mistake acquisition already avoids, where one site's WAF
block does not cancel the nineteen after it. The stage is still a failure, and it keeps the
numbers of the calls that worked: half a corpus extracted is still half a corpus extracted.

**Summary vs error** — a `StageRun` carries both. The `summary` is the line a person reads
and says `1 of 19 failed`; the `error` is every failure joined, for a machine. Rendering the
second in place of the first shows one source's error as though it were the whole story.

## Retrieval

**Arm** — one retriever feeding the fusion. There are two: BM25 over FTS5 in
`centinel.db`, and cosine over `chunks.lance/`. They are deliberately independent stores
— either rebuilds without touching the other — which is why the BM25 arm stays on FTS5
rather than moving to LanceDB's own Tantivy, and why Lance's built-in RRF reranker goes
unused: it can only fuse arms Lance owns.

**Rank vs pool** — a rank is a position *inside* a set and says nothing about the size of
that set. RRF weights by rank alone, so the vector arm's rank 1 counts exactly the same
whether it was drawn from 397,830 vectors or from 2,309. *Why it matters:* a partly
embedded corpus therefore does **not** degrade gently — it promotes confident results
from a tiny pool and looks identical to a complete one. It is the same error shape as
`pages_needing_ocr`: a chunk's absence from an arm is a fact about what has been
*processed*, never about whether it answers the question. The place to read how much has
been processed is `centinel embed --dry-run`, which computes it as the set difference it
is. `search` used to print a share from a plain chunk count on every query; at 21.7
million chunks that count took 99 s cold and timed MCP searches out, and the number
ignored `--source`, counted stale vectors, and read as zero whenever the vector arm
failed. A query that audits the corpus to decorate its result was the design fault.

**Method** — the name of the pipeline that produced this ordering, assembled from what
actually ran: `bm25`, `bm25→rerank`, `bm25+vector→rrf`, `bm25+vector→rrf→rerank`. It is
built rather than written out per call site, because it is the one field a reader trusts
to know what they are looking at, and a stale literal there is worse than no field. Its
peers `no_vectors` and `no_rerank` carry *why* a stage did not run — an absent stage is a
different answer, not a slower one, and neither is left to be inferred.

**Always on vs always available** — §6.3 makes reranking always on, which is a rule about
there being no flag that silently returns worse results. It is not a promise that a
machine whose rerank server is down refuses to search. A server that is not answering
degrades the ordering and says so; it never turns a query into an error the reader cannot
act on.

**Handle** — a hash that identifies one blob *and* that the tool will accept back. The
rule is that anything Centinel prints, Centinel takes back, by prefix, git-style. A
citation is only useful if the form on screen is the form you can type; printing an
identifier the tool then refuses is worse than printing nothing, because it looks like it
worked. `search`, `read` and `open` all lead their provenance line with one.

**A `download` page is bytes; a `read` page is characters.** Both verbs slice one
document with `offset`, and the two numbers stop agreeing at the first character that is
not ASCII. `read` counts characters because its caller is budgeting a context window and
must never be handed half a codepoint as text; `download` counts raw bytes because its
caller is reassembling a file and checking the result against `data_sha` — a hash of
bytes, which a character count cannot address. An offset carried from one verb to the
other is the quiet way to build a corrupt file out of two honest answers.

**Original vs derived blob** — the bytes as served versus what an extraction or a
transcription produced from them. Both are addressable. Only the first is an Observation
— no server ever served the second — which is why resolving a derived hash means finding
the Observation it was derived *from* and saying so.

**Placement** — where a chunk of text sits: which address, which derived blob, which
character span. A chunk can have several, because identical text appears under several
addresses; each placement is a separate document with its own bytes, so each carries its
own handle. *Why it matters:* **the address is part of a placement's identity, and the
derived blob is not enough on its own.** Two pages can extract to byte-identical text —
two proclamations issued the same day, once the template is stripped — and every rule that
treated one derived blob as one document lost the addresses after the first: the index key
collapsed them, and the resume predicate called them done. That is 285 of 1005 pages
collected, extracted, and absent from every search, each citing another page's URL.

**Title** — the document's own name, which on a `.gov` page is in `<title>`, `og:title`
and `<h1>` and **nowhere in the body**. So it is written into the extracted text as an
`# H1`, not merely recorded beside it: only the text is searched, and as a heading it
enters every chunk's heading path. The same rule the caption extractor already followed,
for the same reason — a recording titled *"Mayor Castor 2026 Budget"* never says "Castor"
aloud, and a proclamation page never says what it proclaims.

## Host readiness

**Need** — what a missing binary costs: `required` (code calls it and a stage stops),
`optional` (code calls it and a stage degrades), or `planned` (nothing calls it yet, and
the pipeline that will is not built). *Why it matters:* `pdftoppm` and `tesseract` were
reported as required with zero call sites between them, so a correctly installed machine
was told it was not ready. A readiness check that is wrong pessimistically is the kind
people learn to ignore.

**Gate** — a pipeline stage that a set of servers blocks: search, which needs the embed
and rerank servers, or transcription, which needs the transcribe server. Rolled up per
*stage*, not per server: search is blocked when either of its two is down, and `doctor`
says which stage a closed port costs.

**The fix** — what resolves a missing dependency. For a server it is spelled in exactly one
place, `Endpoint::reachable`'s error: nothing is answering at this `base_url` — start a
server for this model there, or point `[inference]` at one. The command that once fixed a
missing model was written out at seven call sites before it had one place, so renaming it
would have left six of them telling people to run something that did not exist.

**Stale** — a binary that is present and working but old enough that breakage is expected
rather than surprising. Only `yt-dlp` answers, because it is the one dependency whose
staleness is a *predictable* failure: it warns at ninety days and ships releases in
emergency clusters.

## This build

**Origin** — which authority says what a newer Centinel is for *this* binary: a **clone**
somebody made, cargo's own **checkout** (`cargo install --git`, which is the curl pipe when
it builds), a prebuilt **release binary** (the curl pipe when a release carries one this
host can run), or nothing. It is `install.sh`'s opening decision — *a curl pipe installs
from git, a clone installs the clone* — read back at the other end of the binary's life.
*Why it matters:* cargo's checkout carries the same workspace and the same `.git` a clone
does, and its `origin` is a bare mirror in `$CARGO_HOME` pinned to one revision. Classified
as a clone, every pipe install would be told to `git pull` a copy of itself and would find
nothing, forever. A release binary stamps the runner's directory, which exists on no
machine it lands on — a third stamp says CI built it, so the report reads *release binary*
rather than pointing at `/home/runner` and calling the sources lost.

**Stamped, not looked for.** The origin is a build-time record — `build.rs` writes the
source directory and the commit into the binary — because the alternative, hunting for a
checkout beside the working directory, answers about *a* clone rather than *the* clone. Two
checkouts on one machine, or a checkout moved after installing, and the report is about
sources that never produced the program running.

**Answered vs newer** — whether either authority spoke, against what it said. A separate
field for the same reason **Truncated** is one: an unreachable GitHub and a current install
both leave `newer: false`, and only one of them means *up to date*. The report says
`nothing answered` rather than assuring somebody of something nobody said.

**The installer is the installer, at both ends.** `update` decides *which* sources and
*where*, and `install.sh` decides everything else — a release binary or a build, which
target's binary, `target-cpu`, and where it goes. Reproducing any of that in Rust would be
a second copy of the installer, wrong the first time the real one changed, and its failure
is the quiet kind: a binary built for the wrong CPU, or one put where an older copy
shadows it on `PATH`.

## External programs

**Tool** — one invocation of an external program: `yt-dlp`, `ffmpeg`, whichever
application opens a PDF. The only way this codebase starts a child process.
*Why it matters:* every child it starts dies with its caller, carries a deadline, and
never reads our stdin. Seven call sites used to make those choices separately, and all
seven made none of them.

**Deadline** — the bound on a call's *total* time. Every child process has one, sized for
what it is doing: seconds for a version probe, half an hour for ffmpeg to decode a
meeting. A reader of one document gets two minutes, `extract::READ_DEADLINE`, whether
it is `pdftotext` or a contained reader. A transcription request has one too, sized by its
audio — ten minutes plus three times the recording — because a server answers nothing
until it has transcribed the whole thing, and a deadline that fits a three-hour meeting
would guard nothing for a thirty-second clip. Before transcription moved to a server it
ran in a child process whose honest duration was hours, so it was guarded by a **stall
timeout** instead — a bound on silence, reset by each line of the worker's stderr, its
**heartbeat**. Nothing streams now, and both went with the worker.

**Refusal vs transport fault** — `yt-dlp` reporting "video unavailable" is evidence about
the video. A missing binary, or a hang that had to be killed, is evidence about this
machine and says nothing about the video. Recording the second as `Gone` would mark a live
recording deleted, which is the mistake **Blocked** (below) exists to prevent one level up.

## The record

**Resource** — an *address*, not a thing in the world. The same meeting reachable four ways
is four Resources, and the model makes no claim they are related. *Why it matters:*
identity resolution across access paths is fuzzy, and a wrong merge silently corrupts the
record. Four honest rows beat one confident wrong one.

**Observation** — one **successful** acquisition, always backed by bytes. There is no
failure variant, by construction. Failures mutate `ResourceStatus` in place instead.

**Blocked** — refused in a way that is *not* evidence of absence: WAF 403, 429, robots
denial, YouTube's bot wall. Distinct from `Gone` because a CloudFront 403 would otherwise
be indistinguishable from "the page didn't change", and recording it as `Gone` would log a
live page as deleted.

**BlobSha vs Fingerprint** — the hash of the bytes *as served* (evidentiary: what the
server actually gave us) versus the hash of *normalized* content (the change signal). A
page whose only variation is a rotated CSRF token moves the first and not the second.

**DiscoveryRun** — a full snapshot of the Resource set one enumeration observed. A sitemap
*is* one of these, not a separate entity. Resources appearing and vanishing between runs
is the discovery delta. *Why it matters:* a truncated snapshot looks exactly like a source
that shrank, so nothing may silently cap one — which is why `run --limit` applies to
collection and not to discovery.

**Scope** — the origin and path a seed covers: `/TampaDSA` covers `/TampaDSA` and
`/TampaDSA/…`, and `/` covers the host. *Why it matters:* on a platform host a seed's path
is the whole of what was asked for, and the `links` walk would otherwise crawl the
platform. A host's own sitemap is not narrowed by it.

**Discovery failed** — an enumeration that could read nothing that lists the site's pages,
as against one that read a sitemap and found it empty. *Why it matters:* the two were both
zero addresses and a stopped run. An unpinned walk that fails gives way to `links`; a
pinned one reports it.

**Pass** — one enumeration in progress: the queue, the ceilings, and what has been kept.
Held by `strategies::crawl`, handed to a strategy, and the reason a strategy carries only
what makes it different from another strategy — how it parses a page and what it queues
next. *Why it matters:* a strategy must not decide what a ceiling means. Written per
strategy, that rule is wrong per strategy, and both copies had to learn separately that the
address cap has to be re-tested *after* the loop, because a walk that fills its ceiling on
its last iteration has no next iteration to notice. Distinct from `Walk`, which is the
narrow trait the **host** implements — one paced GET and the bounds — and which a test
substitutes.

**Truncated** — an enumeration that stopped on a ceiling rather than on the end of the
source. A field on `Enumeration`, answered by every Source, and the one caveat that
changes what the count *means* rather than qualifying it — so a count is printed as *at
least* n wherever it is true. *Why it matters:* it was inferred three ways and none of
them worked. A shrinking delta cannot fire on a first run or on a source that genuinely
grew past the cap; a `stopped at` substring in the warning list starts lying the day the
wording changes; and the strategy that stopped early is the only thing that ever knew.
`dunedin.gov` printed a checkmark beside 500 addresses against a real 1,625.

## Structure

The architecture vocabulary — **module**, **interface**, **implementation**, **depth**,
**seam**, **adapter**, **leverage**, **locality** — is defined in the `codebase-design`
skill and used here exactly as written there. In particular:

- **the interface is the test surface** — `acquire`'s loop is tested through `Source`, by a
  scripted adapter, which is how resumption, liveness-on-refusal and multi-artifact
  addresses became testable without standing up HTTP or `yt-dlp`;
- **one adapter is a hypothetical seam, two is a real one** — the `Source` trait was
  drawn before the second adapter existed, which is why its first shape was wrong.
