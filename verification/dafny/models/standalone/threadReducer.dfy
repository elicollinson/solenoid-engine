// MODEL of the AG-UI thread reducer: src/harness/ag-ui/reducer.ts.
//
// Hand-transcribed, not generated: the reducer is typed against
// @ag-ui/core's schema types, which LemmaScript cannot take. Every event but
// MESSAGES_SNAPSHOT goes through one of three operations on the thread,
// modelled here over messages that carry an id and anything else. A
// randomized test, tests/harness/thread-reducer.test.ts, checks the same
// properties on the real applyEvent.

datatype Msg<P> = Msg(id: string, payload: P)

predicate UniqueIds<P>(t: seq<Msg<P>>)
{
  forall i, j :: 0 <= i < j < |t| ==> t[i].id != t[j].id
}

// thread.findLastIndex((m) => m.id === id), -1 for none.
function LastIndex<P>(t: seq<Msg<P>>, id: string): int
  ensures -1 <= LastIndex(t, id) < |t|
  ensures LastIndex(t, id) >= 0 ==> t[LastIndex(t, id)].id == id
  ensures forall j :: LastIndex(t, id) < j < |t| ==> t[j].id != id
  ensures LastIndex(t, id) == -1 ==> forall j :: 0 <= j < |t| ==> t[j].id != id
{
  if |t| == 0 then -1
  else if t[|t| - 1].id == id then |t| - 1
  else LastIndex(t[..|t| - 1], id)
}

// upsert: replace the message with this id, or append when there is none.
// `build` keeps the id it is given (every caller in reducer.ts does).
function Upsert<P>(t: seq<Msg<P>>, id: string, built: P): seq<Msg<P>>
{
  var k := LastIndex(t, id);
  if k == -1 then t + [Msg(id, built)] else t[k := Msg(id, built)]
}

// update / mapToolCall: change the message at a found index, keeping its id;
// a missing one leaves the thread as it is.
function Change<P>(t: seq<Msg<P>>, k: int, changed: P): seq<Msg<P>>
  requires -1 <= k < |t|
{
  if k == -1 then t else t[k := Msg(t[k].id, changed)]
}

// What every non-snapshot event does to the thread (UpsertIsFramed,
// ChangeIsFramed): at most one message replaced in place, at most one
// appended at the end; nothing removed or reordered, every other message
// the very same.

lemma UpsertIsFramed<P>(t: seq<Msg<P>>, id: string, built: P)
  ensures var r := Upsert(t, id, built);
    |r| <= |t| + 1 && |r| >= |t|
    && (|r| == |t| + 1 ==> r[..|t|] == t && r[|t|].id == id && forall j :: 0 <= j < |t| ==> t[j].id != id)
    && (|r| == |t| ==> exists k :: (0 <= k < |t| && t[k].id == id && r[k].id == id
          && forall i :: 0 <= i < |t| && i != k ==> r[i] == t[i]))
{
  var k := LastIndex(t, id);
  if k == -1 {
    assert (t + [Msg(id, built)])[..|t|] == t;
  }
}

lemma ChangeIsFramed<P>(t: seq<Msg<P>>, k: int, changed: P)
  requires -1 <= k < |t|
  ensures var r := Change(t, k, changed);
    |r| == |t| && forall i :: 0 <= i < |t| ==> r[i].id == t[i].id && (i != k ==> r[i] == t[i])
{}

// Ids stay unique: an upsert appends only an id the thread does not have,
// and a replacement or change keeps the id where it was.
lemma UpsertKeepsIdsUnique<P>(t: seq<Msg<P>>, id: string, built: P)
  requires UniqueIds(t)
  ensures UniqueIds(Upsert(t, id, built))
{
  UpsertIsFramed(t, id, built);
}

lemma ChangeKeepsIdsUnique<P>(t: seq<Msg<P>>, k: int, changed: P)
  requires UniqueIds(t) && -1 <= k < |t|
  ensures UniqueIds(Change(t, k, changed))
{
  ChangeIsFramed(t, k, changed);
}

// With unique ids, the message an upsert or update reaches is the only one
// with that id: findLastIndex and findIndex agree.
lemma LastIsOnly<P>(t: seq<Msg<P>>, id: string)
  requires UniqueIds(t)
  ensures LastIndex(t, id) >= 0 ==> forall j :: 0 <= j < |t| && t[j].id == id ==> j == LastIndex(t, id)
{}

// A run of events, each an upsert or a change: framing and unique ids hold
// all along, so a message no event names is never touched.
datatype Op<P> = Up(id: string, built: P) | Ch(id: string, changed: P)

function Apply<P>(t: seq<Msg<P>>, op: Op<P>): seq<Msg<P>>
{
  match op
  case Up(id, built) => Upsert(t, id, built)
  case Ch(id, changed) => Change(t, LastIndex(t, id), changed)
}

function Run<P>(t: seq<Msg<P>>, ops: seq<Op<P>>): seq<Msg<P>>
  decreases |ops|
{
  if |ops| == 0 then t else Run(Apply(t, ops[0]), ops[1..])
}

predicate Names<P>(ops: seq<Op<P>>, id: string) { exists k :: 0 <= k < |ops| && ops[k].id == id }

lemma RunKeepsIdsUnique<P>(t: seq<Msg<P>>, ops: seq<Op<P>>)
  requires UniqueIds(t)
  ensures UniqueIds(Run(t, ops))
  decreases |ops|
{
  if |ops| > 0 {
    match ops[0]
    case Up(id, built) => UpsertKeepsIdsUnique(t, id, built);
    case Ch(id, changed) => ChangeKeepsIdsUnique(t, LastIndex(t, id), changed);
    RunKeepsIdsUnique(Apply(t, ops[0]), ops[1..]);
  }
}

// A message no event names keeps its place and its content.
lemma UnnamedMessageIsUntouched<P>(t: seq<Msg<P>>, ops: seq<Op<P>>, i: nat)
  requires i < |t| && !Names(ops, t[i].id)
  ensures i < |Run(t, ops)| && Run(t, ops)[i] == t[i]
  decreases |ops|
{
  if |ops| > 0 {
    var t1 := Apply(t, ops[0]);
    match ops[0]
    case Up(id, built) =>
      UpsertIsFramed(t, id, built);
      assert t[i].id != id;
      assert t1[i] == t[i];
    case Ch(id, changed) =>
      ChangeIsFramed(t, LastIndex(t, id), changed);
      assert LastIndex(t, id) != i;
      assert t1[i] == t[i];
    assert !Names(ops[1..], t1[i].id) by {
      forall k | 0 <= k < |ops| - 1 ensures ops[1..][k].id != t1[i].id { assert ops[1..][k] == ops[k + 1]; }
    }
    UnnamedMessageIsUntouched(t1, ops[1..], i);
  }
}
