# Search bench, lme-r and measuring a ranking change

A ranking change becomes a default only after it is measured. This page covers
the instruments for that and how to run each one on the live host:

- the **search bench**: a synthetic corpus that ships with Memrain, scored on
  its own throwaway brain at no model spend;
- **lme-r**: LongMemEval in retrieval-only mode, which pays only for embeddings;
- the **live eval set**, labelled on the admin Labelling page;
- the paid **takes quality** eval.

On the host every command runs inside the container. The CLI there is
`bun run src/cli.ts`, not `memrain`:

```bash
sudo docker exec deploy-memrain-1 bun run src/cli.ts eval bench
```

The container's config directory is `/home/bun/.memrain`, which is on EFS and
survives a rebuild. Write anything you want to keep there. `/tmp` and
`/home/bun/.cache` are lost when the container is recreated.

## The search bench

```bash
bun run src/cli.ts eval bench [--k12] [--json] [--write-snapshot] [--sealed]
```

The corpus is in `src/eval/bench/`. It holds 57 fictional pages (people,
projects, meetings, code notes, decisions, transcripts and five German pages)
and 20 mail-noise pages: newsletters, automatic replies, receipts and
invitations that repeat the same names and terms, indexed under a `mailbox`
source. `qrels.json` has 67 tagged queries (`kind:*`, `intent:*`, `noise:mail`,
plus a language), six questions the corpus cannot answer, and three decoys.
The `kind:*` tag is the query's family: title in the query, alias, entity
state, rare term, paraphrase, multi-session, generic-to-named (a generic label
for a named thing), short-vs-rich (a two-word and a full-sentence form of one
question) and abstention.

Every query belongs to a split: `dev` or `sealed`, the holdout. A query that
names no `split` is drawn by a hash of its id (seed 42, 30% sealed, the rule
`eval qrels build` uses), so a query never moves between the two as the file
grows. A run scores the dev queries only: the overall, per-tag and per-query
figures, `--json` and the snapshot never hold a sealed query, and
`by_split.dev` gives the dev figures by family. `--sealed` also scores the
holdout and adds `by_split.sealed`, aggregate figures only. Run it for a
release decision, never while tuning, and never change ranking code in
reaction to it: a holdout that steered a change no longer measures it.
`eval gate --bench --split dev` gates on the dev queries alone; the gate's
output also carries `by_split` and `by_family` means.

The command builds a temporary PGLite brain, embeds every page and query with
the deterministic embedder, runs each query through the real hybrid search
with every paid stage off, and deletes the brain. It never opens your brain and
needs no config. It reads its own spend ledger before and after, and any call
fails the run.

The report gives hit@5, MRR, nDCG@10 and recall@10 overall and per tag, and a
line `DECOYS: 0/3 passed`. A decoy is a planted wrong answer. If the scorer
accepts one, it would accept the same mistake from the search, and none of the
other numbers count. `snapshot.matches` says whether every query still ranks
the same pages as `src/eval/bench/snapshot.json`.

- `--k12` runs the bench a second time without the mail noise and reports
  whether the mailbox pushed any page people wrote off its rank. It fails when a
  mail page ranks first for any query, or when the `noise:mail` queries lose
  hit@5 or more than 0.01 MRR.
- `--write-snapshot` rewrites the snapshot. Run it in a checkout, not in the
  container (`cd deploy/memrain && bun run src/cli.ts eval bench
  --write-snapshot`): in the container it would write into the image's `/app/src`,
  which no commit sees and the next rebuild discards. Commit a new snapshot only
  for a ranking change you mean to make, in its own commit, so the diff shows
  which queries moved.

Exit 0 when every decoy was rejected, nothing was spent, no query threw and
(with `--k12`) K12 held; 1 otherwise; 2 when `MEMRAIN_CONTEXTUAL_LLM` is set,
because indexing would then call a model.

The deterministic embedder matches shared words, not meaning, and the corpus is
small, so the bench is easy: most queries hit. Its job is to catch regressions
and prove a refactor changed nothing. It cannot show small improvements.

### Holding a refactor to zero change

```bash
bun run src/cli.ts eval gate --bench --write-baseline   # before the change
bun run src/cli.ts eval gate --bench --max-drop 0       # after it
```

`--bench` runs the regression gate on the bench instead of the live brain. Its
baseline lives in `<config-dir>/eval-bench-baseline.json`, which is
`/home/bun/.memrain/eval-bench-baseline.json` in the container. A decoy the
scorer accepts fails the gate.

## lme-r: LongMemEval, retrieval only

```bash
bun run src/cli.ts eval longmemeval --retrieval-only --dry-run --dir /home/bun/.memrain/longmemeval
bun run src/cli.ts eval longmemeval --retrieval-only --max-usd 3 \
  --dir /home/bun/.memrain/longmemeval --out /home/bun/.memrain/lme-runs/base
```

Each question gets a fresh brain built from its history, and the question goes
through the same search as the judged run (see [LONGMEMEVAL.md](LONGMEMEVAL.md)).
Then it stops. Nothing answers and nothing judges. The score is whether the
evidence sessions came back:

- `recall_any_at_5`: at least one evidence session among the distinct sessions
  of the top five chunks. This is the lme-r headline figure.
- `recall_all_at_5`, `recall_any_at_10`, `recall_all_at_10`, `ndcg_at_10`.

Questions without evidence sessions (the abstention ones) are left out of the
averages; `recall_scored` says how many counted.

Next to the scores the summary reports, as `n`, `p50`, `p95` and `mean`:
`search_latency_ms` (the search call per question, query embedding included;
a cache hit makes that a local read), `retrieved_context_chars` and
`retrieved_context_tokens` (the chunk text handed back, tokens estimated as
characters / 4). A judged run reports them too.

To run the same harness on LoCoMo, convert its conversations first:

```bash
bun run src/cli.ts eval locomo --in locomo10.json --out /home/bun/.memrain/locomo-dev.json \
  --conversations conv-44,conv-47,conv-48
bun run src/cli.ts eval longmemeval --retrieval-only --dataset /home/bun/.memrain/locomo-dev.json \
  --max-usd 1 --dir /home/bun/.memrain/longmemeval --out /home/bun/.memrain/lme-runs/locomo
```

One question per QA, except the adversarial category; the gold sessions are the
ones holding the QA's evidence turns. Seven conversations (conv-26, 30, 41, 42,
43, 49, 50) are the holdout and convert only with `--custodian`.

Only embeddings are paid, and they go through the same ledger as the judged
run: each call is reserved at its worst case before it is sent and settled
after. `--max-usd` is required. `--answer-model` and `--judge-model` are
refused because nothing would use them. Vectors are cached in
`<dir>/embed-cache.sqlite`, keyed by model and text, so a repeat run over the
same questions embeds nothing and costs nothing. Keep `--dir` on EFS, as above,
or the dataset download and the cache are lost with the container.

The summary (`<out>/summary.json`) is labelled `LongMemEval-retrieval-only`. A
judged run cannot resume in a retrieval-only directory, and the reverse is
refused too. All other options, exit codes, resume and `--settle` behave as in
the judged run.

## Ranking changes

A ranking change becomes the default only after the bench, lme-r and, where the
change is large, a sealed run under a pre-registration
([PREREG-TEMPLATE.md](PREREG-TEMPLATE.md)) say it is not worse. The five
ranking flags that used to ship off were measured that way on 2026-12-19 (lme-r
over the first 100 questions and the bench, each flag on against the baseline):
page-grain fusion, the keyword-arm confidence downweight and exact lookup are
now the default ranking; the metadata-boost gate and the soft entity-truth
boost changed no result on either eval and were removed, keeping the ranking
they would have changed. The rank priors (an organization query prefers company
pages over person pages, a quote request the document over the speaker's
profile, a "when" question dated rows) were added the same way.

## The live eval set

Real queries are collected only while capture is on. Add this to
`/home/bun/.memrain/memrain.yml` on the host's EFS mount (the file sits next to
`config.json`), then restart the container:

```yaml
evalCapture:
  enabled: true
```

```bash
sudo docker restart deploy-memrain-1
```

The server reads `memrain.yml` only at start, and `deploy.sh` does not recreate
a container whose image did not change, so a restart is the step that applies
it. Captured queries are scrubbed of personal data before they are stored
unless you also set `scrub: false`.

Then open **Labelling** in the admin panel (Operations section). For each
captured query, click Review. You see the top ten documents the current search
returns; mark every one that answers the query, add tags such as
`intent:topic kind:alias`, and save. Leave Split on `auto`: three in ten
queries then go to the sealed set, chosen by a hash of the query, so your own
choices cannot tilt it. Dismiss captures that are not worth a label. The page
shows how many dev and sealed labels exist against the target of 150.

Labelled dev queries are what you tune and compare against. Sealed ones are
scored only by the sealed A/B run, once per pre-registration. That run reads a qrels file, so
export the labels first; the file keeps each label's split and every document
you marked:

```bash
sudo docker exec deploy-memrain-1 bun run src/cli.ts eval qrels build \
  --out /home/bun/.memrain/qrels.live.local.json
```

Then pass `--qrels /home/bun/.memrain/qrels.live.local.json --split sealed` to
the sealed run described in [PREREG-TEMPLATE.md](PREREG-TEMPLATE.md).

## Takes quality (paid)

```bash
bun run src/cli.ts eval takes-quality --dry-run [--limit 20]
bun run src/cli.ts eval takes-quality --out /home/bun/.memrain/takes-quality/run1 [--max-usd 0.05] [--limit 20]
```

A Haiku judge scores a sample of your active takes, one call per take (about
$0.001 each), on five dimensions from 1 to 10: accuracy, attribution, weight
calibration, kind classification and signal density. The summary gives each
dimension's mean and minimum and a verdict: `pass` when every mean is at least
7, `inconclusive` under two scored takes. The judge sees only the take's row
(claim, kind, holder, weight, domain), never its page, and never a take from a
diary source or a source that opts out of model reads.

Nothing runs it but this command. Each call is reserved at its worst case on
`<out>/ledger.jsonl` before it is sent; a call that could pass `--max-usd`
(default $0.05) is not sent. Running again with the same `--out` resumes and
judges no take twice.
